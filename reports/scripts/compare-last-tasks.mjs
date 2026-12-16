/**
 * Compare recent DeepSeek Harness turns by real workload and token usage.
 * Reads multi-frame zstd session logs under ~/.dsh/sessions.
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import { estimateTokens } from '../local-plugins/dsh-tool-optimizer/lib/optimize.js'

const args = process.argv.slice(2)
function arg(name, def) {
  const i = args.indexOf('--' + name)
  return i >= 0 && args[i + 1] ? args[i + 1] : def
}
const SESSION_ROOT = path.join(os.homedir(), '.dsh', 'sessions')
const sinceMs = Date.parse(arg('since', '2026-12-15T00:00:00+08:00'))
const outFile = arg('out', '')
const onlyFile = arg('file', '')

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(b => b && (b.type === 'text' || typeof b.text === 'string')).map(b => String(b.text || '')).join('')
}
function local(ms) {
  if (!ms) return '-'
  return new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
}
function add(obj, key, val) { obj[key] = (obj[key] || 0) + (Number(val) || 0) }

function sessionFiles() {
  if (onlyFile) return [onlyFile]
  const out = []
  for (const d of fs.readdirSync(SESSION_ROOT, { withFileTypes: true })) {
    if (!d.isDirectory()) continue
    const base = path.join(SESSION_ROOT, d.name)
    for (const s of fs.readdirSync(base, { withFileTypes: true })) {
      if (!s.isDirectory()) continue
      const f = path.join(base, s.name, 'session.v4.jsonl.zstd')
      if (fs.existsSync(f)) out.push(f)
    }
  }
  return out
}
function* frames(buf) {
  const offs = []
  for (let i = 0; i < buf.length - 4; i++) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xB5 && buf[i + 2] === 0x2F && buf[i + 3] === 0xFD) offs.push(i)
  }
  offs.push(buf.length)
  for (let k = 0; k < offs.length - 1; k++) {
    try { yield zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1])).toString('utf8') } catch { /* ignore */ }
  }
}

const turns = new Map()
const headers = []
for (const file of sessionFiles()) {
  const buf = fs.readFileSync(file)
  let carry = ''
  for (const chunk of frames(buf)) {
    const lines = (carry + chunk).split('\n')
    carry = lines.pop() || ''
    for (const line of lines) {
      if (!line.trim()) continue
      let o
      try { o = JSON.parse(line) } catch { continue }
      if (!o || !o.type) continue
      const t = Number(o.time) || 0
      if (t && t < sinceMs - 6 * 60 * 60 * 1000) continue

      if (o.type === 'request/header') {
        const h = o.data && o.data.header || {}
        const tools = Array.isArray(h.tools) ? h.tools : []
        headers.push({
          time: t,
          tools: tools.length,
          schemaTokens: estimateTokens(JSON.stringify(tools)),
          chatcut: tools.filter(x => String(x.name || '').startsWith('mcp__chatcut')).length,
          hasBatch: tools.some(x => x.name === 'batch_tools'),
          hasLoadTools: tools.some(x => String(x.name || '').includes('load_tools')),
          model: h.config && h.config.model || h.model || ''
        })
        continue
      }
      const turnId = o.data && o.data.turn
      if (turnId === undefined || turnId === null) continue
      let rec = turns.get(String(turnId))
      if (!rec) {
        rec = {
          turn: String(turnId), session: path.basename(path.dirname(file)),
          start: 0, end: 0, steps: 0, userChars: 0, userText: '',
          assistantMsgs: 0, assistantChars: 0,
          usage: { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0 },
          calls: 0, callNames: {}, argsChars: 0, results: 0, resultChars: 0, resultTokensEst: 0,
          maxResultChars: 0, errorResults: 0, optimizedMarkers: 0, dedupMarkers: 0,
          batchCalls: 0, jobs: 0, deliverables: 0, workspaceChanges: 0
        }
        turns.set(String(turnId), rec)
      }
      if (o.type === 'turn/start') rec.start = rec.start ? Math.min(rec.start, t) : t
      if (o.type === 'turn/end') rec.end = rec.end ? Math.max(rec.end, t) : t
      if (o.type === 'step/start') rec.steps++
      if (o.type === 'user/message') {
        const txt = textOf(o.data.content)
        if (txt) { rec.userText = txt; rec.userChars = txt.length }
      }
      if (o.type === 'assistant/message') {
        rec.assistantMsgs++
        const m = o.data.message || {}
        rec.assistantChars += textOf(m.content).length
        const u = o.data.usage || {}
        for (const k of Object.keys(rec.usage)) add(rec.usage, k, u[k])
      }
      if (o.type === 'tool/call') {
        rec.calls++
        const name = o.data.name || '?'
        rec.callNames[name] = (rec.callNames[name] || 0) + 1
        rec.argsChars += String(o.data.arguments || '').length
        if (name === 'batch_tools') rec.batchCalls++
      }
      if (o.type === 'tool/result') {
        rec.results++
        const m = o.data.message || {}
        const txt = textOf(m.content)
        rec.resultChars += txt.length
        rec.resultTokensEst += estimateTokens(txt)
        if (txt.length > rec.maxResultChars) rec.maxResultChars = txt.length
        if (m.isError) rec.errorResults++
        if (txt.includes('[tool-optimizer #')) rec.optimizedMarkers++
        if (txt.includes('重复输出已折叠')) rec.dedupMarkers++
      }
      if (o.type === 'job/registered') rec.jobs++
      if (o.type === 'deliverables/presented') rec.deliverables++
      if (o.type === 'workspace/changes') rec.workspaceChanges++
    }
  }
}

function headerFor(rec) {
  const t0 = rec.start || sinceMs
  let h = headers.filter(x => x.time <= t0 + 2000).sort((a, b) => b.time - a.time)[0]
  if (!h) h = headers.filter(x => x.time <= (rec.end || t0)).sort((a, b) => b.time - a.time)[0]
  return h || null
}

const rows = Array.from(turns.values())
  .filter(r => (r.start || r.end || 0) >= sinceMs)
  .sort((a, b) => (a.start || a.end) - (b.start || b.end))
  .map(r => {
    const h = headerFor(r)
    const u = r.usage
    return {
      turn: r.turn,
      startLocal: local(r.start), endLocal: local(r.end),
      durationSec: r.start && r.end ? Math.round((r.end - r.start) / 1000) : null,
      preview: r.userText.replace(/\s+/g, ' ').slice(0, 90),
      userChars: r.userChars,
      modelRequests: r.assistantMsgs,
      steps: r.steps,
      tokens: u,
      tokensPerRequest: r.assistantMsgs ? Math.round(u.totalTokens / r.assistantMsgs) : 0,
      toolCalls: r.calls,
      toolNames: Object.entries(r.callNames).sort((a, b) => b[1] - a[1]),
      argsChars: r.argsChars,
      toolResults: r.results,
      resultChars: r.resultChars,
      resultTokensEst: r.resultTokensEst,
      maxResultChars: r.maxResultChars,
      errorResults: r.errorResults,
      optimizedMarkers: r.optimizedMarkers,
      dedupMarkers: r.dedupMarkers,
      batchCalls: r.batchCalls,
      jobs: r.jobs,
      deliverables: r.deliverables,
      workspaceChanges: r.workspaceChanges,
      schema: h ? { tools: h.tools, schemaTokens: h.schemaTokens, chatcut: h.chatcut, hasBatch: h.hasBatch, hasLoadTools: h.hasLoadTools, at: local(h.time) } : null
    }
  })

console.log('SINCE', local(sinceMs), 'TURNS', rows.length)
for (const r of rows) {
  console.log([
    r.startLocal + '~' + r.endLocal,
    'turn=' + r.turn.slice(0, 8),
    'req=' + r.modelRequests,
    'steps=' + r.steps,
    'tok=' + r.tokens.totalTokens + '(in' + r.tokens.inputTokens + '/cache' + r.tokens.cacheReadTokens + '/out' + r.tokens.outputTokens + ')',
    'tok/req=' + r.tokensPerRequest,
    'tools=' + r.toolCalls,
    'res=' + r.toolResults + 'chars=' + r.resultChars + 'max=' + r.maxResultChars,
    'batch=' + r.batchCalls,
    'schema=' + (r.schema ? r.schema.tools + '/' + r.schema.schemaTokens : '-'),
    'preview=' + r.preview
  ].join(' | '))
}
if (outFile) {
  fs.writeFileSync(outFile, JSON.stringify({ since: local(sinceMs), rows, headers: headers.filter(h => h.time >= sinceMs) }, null, 2))
  console.log('WROTE', outFile)
}
