import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { optimizeBody, estimateTokens, utf8Bytes, flattenPlainText, stableStringify } from '../local-plugins/dsh-tool-optimizer/lib/optimize.js'

const ROOT = 'C:/Users/<user>/.dsh/sessions'
const OUT = 'F:/workspace/token-audit/replay-results.json'
const DEFAULTS = {
  enabled: true, dedupe: true, dedupeTtlMs: 600000, minChars: 1500, errorMinChars: 4000,
  budgetChars: 12000, headLines: 110, tailLines: 50, maxErrorLines: 40, maxLineChars: 400,
  minSavingChars: 600, keepRatioMax: 0.75, maxSpillBytes: 4000000,
  denoise: true, jsonCompact: true, jsonTable: true,
  skipTools: ['read', 'write', 'edit', 'apply_patch', 'read_image']
}
const skipSet = new Set(DEFAULTS.skipTools)
const ERROR_RE = /(?:\berror\b|\b(?:fail|failed|failure|exception|fatal|panic|traceback|timeout|timed out|denied|refused|segfault|assert(?:ion)?|not found|no such file)\b|错误|失败|异常|超时|拒绝|报错)/i

function listSessions() {
  const out = []
  const dirs = fs.readdirSync(ROOT, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(ROOT, d.name))
  for (const dir of dirs) {
    for (const sub of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue
      const f = path.join(dir, sub.name, 'session.v4.jsonl.zstd')
      if (fs.existsSync(f)) out.push({ id: sub.name, file: f, size: fs.statSync(f).size })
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
    try { yield zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1])).toString('utf8') } catch { /* skip malformed frame */ }
  }
}

function readEvents(file) {
  const buf = fs.readFileSync(file)
  let carry = ''
  const calls = new Map()
  const results = []
  for (const chunk of frames(buf)) {
    const lines = (carry + chunk).split('\n')
    carry = lines.pop() || ''
    for (const line of lines) {
      if (!line.trim()) continue
      let o
      try { o = JSON.parse(line) } catch { continue }
      if (o.type === 'tool/call') {
        calls.set(o.data.callId, { name: o.data.name, args: o.data.arguments, ts: o.time })
      } else if (o.type === 'tool/result') {
        const m = o.data?.message || {}
        const callId = m.toolCallId || m.source?.callId || o.data?.callId
        const call = calls.get(callId)
        results.push({
          ts: o.time,
          callId,
          tool: call?.name || 'unknown',
          args: call?.args,
          isError: Boolean(m.isError || o.data?.isError || m.error),
          content: m.content
        })
      }
    }
  }
  if (carry.trim()) { /* trailing partial line ignored */ }
  return results
}

function buildHeader(id, tool, beforeBytes, bodyBytes, savedTok, pct, lossless, locator) {
  const label = lossless ? '无损重编码' : '结构保留'
  return `[tool-optimizer #${id}] ${tool} 输出已优化（${label}）：${beforeBytes}B -> ${bodyBytes}B，约省 ${savedTok} tokens（-${pct}%）。完整原文：${locator}（Use read with offset/limit or grep.）\n\n`
}

function evaluateSession(s) {
  const results = readEvents(s.file)
  const st = {
    session: s.id, fileSize: s.size, toolResults: results.length, textEligible: 0, skippedTool: 0, skippedSmall: 0,
    skippedMixed: 0, skippedTooLarge: 0, deduped: 0, optimized: 0, gateRejected: 0,
    bytesBeforeAll: 0, bytesAfterAll: 0, tokBeforeAll: 0, tokAfterAll: 0,
    optBytesBefore: 0, optBytesAfter: 0, optTokBefore: 0, optTokAfter: 0,
    dedupeTokSaved: 0, errorLinesTotal: 0, errorLinesKept: 0, byTool: {}
  }
  const seen = new Map()
  let seq = 0
  for (const r of results) {
    const text = flattenPlainText(r.content)
    const tool = r.tool
    if (r.isError) { /* still eligible for compression with higher threshold */ }
    if (skipSet.has(tool)) { st.skippedTool++; continue }
    if (text === undefined) {
      // non-text or mixed content
      st.skippedMixed++; continue
    }
    st.textEligible++
    const beforeBytes = utf8Bytes(text)
    const beforeTok = estimateTokens(text)
    st.bytesBeforeAll += beforeBytes; st.tokBeforeAll += beforeTok
    let afterText = text
    let state = 'unchanged'
    if (text.length > DEFAULTS.maxSpillBytes) { st.skippedTooLarge++; }
    else {
      const minChars = r.isError ? DEFAULTS.errorMinChars : DEFAULTS.minChars
      if (text.length < minChars) { st.skippedSmall++; }
      else {
        // dedupe arm
        let deduped = false
        if (DEFAULTS.dedupe && !r.isError && text.length >= Math.max(500, DEFAULTS.minSavingChars * 2)) {
          const argsKey = stableStringify((() => { try { return JSON.parse(r.args ?? 'null') } catch { return r.args ?? null } })())
          const fp = crypto.createHash('sha256').update(st.session + '\0' + tool + '\0' + argsKey + '\0' + text, 'utf8').digest('hex')
          const prev = seen.get(fp)
          if (prev && r.ts - prev.ts <= DEFAULTS.dedupeTtlMs) {
            const stubLen = '[tool-optimizer #o1abc] 重复输出已折叠：与 12s 前 ops_bash 的输出逐字节相同（原 12345B，已省略避免重复占用上下文）。完整原文：' + 'X'.repeat(80) + '（Use read with offset/limit, or grep on this path.）。若需要最新结果，请重新调用 ' + tool + '。'
            const stubBytes = utf8Bytes(stubLen), stubTok = estimateTokens(stubLen)
            if (stubBytes <= beforeBytes - DEFAULTS.minSavingChars && stubTok < beforeTok) {
              prev.ts = r.ts
              st.deduped++; st.dedupeTokSaved += beforeTok - stubTok
              afterText = stubLen; state = 'deduped'
              deduped = true
            }
          } else {
            seen.set(fp, { ts: r.ts })
            if (seen.size > 800) { for (const k of seen.keys()) { seen.delete(k); if (seen.size <= 400) break } }
          }
        }
        if (!deduped) {
          const cand = optimizeBody(text, DEFAULTS)
          if (cand) {
            const approxAfterBytes = utf8Bytes(cand.body) + 280
            const gate = approxAfterBytes <= beforeBytes * DEFAULTS.keepRatioMax
              && beforeBytes - approxAfterBytes >= DEFAULTS.minSavingChars
              && estimateTokens(cand.body) + 90 < beforeTok
            if (gate) {
              seq++
              const pct = Math.max(1, Math.min(99, Math.round((1 - cand.body.length / text.length) * 100)))
              const locator = 'X'.repeat(120)
              const header = buildHeader('o' + seq.toString(36), tool, beforeBytes, utf8Bytes(cand.body), Math.max(1, beforeTok - estimateTokens(cand.body) - 90), pct, cand.lossless, locator)
              const finalText = header + cand.body
              const afterBytes = utf8Bytes(finalText)
              const afterTok = estimateTokens(finalText)
              if (afterBytes <= beforeBytes * DEFAULTS.keepRatioMax && beforeBytes - afterBytes >= DEFAULTS.minSavingChars && afterTok < beforeTok) {
                afterText = finalText; state = 'optimized'
                st.optimized++
                st.optBytesBefore += beforeBytes; st.optBytesAfter += afterBytes
                st.optTokBefore += beforeTok; st.optTokAfter += afterTok
                // error-line preservation check (sample lines look like errors)
                const errLines = text.split('\n').filter(l => ERROR_RE.test(l) && l.trim().length > 0)
                if (errLines.length) {
                  st.errorLinesTotal += errLines.length
                  for (const el of errLines) {
                    const probe = el.trim().slice(0, Math.min(40, el.trim().length))
                    if (probe.length >= 8 && cand.body.includes(probe)) st.errorLinesKept++
                  }
                }
              } else st.gateRejected++
            } else st.gateRejected++
          } // no candidate -> unchanged
        }
      }
    }
    const afterTok = state === 'unchanged' ? beforeTok : estimateTokens(afterText)
    const afterBytes = state === 'unchanged' ? beforeBytes : utf8Bytes(afterText)
    st.bytesAfterAll += afterBytes; st.tokAfterAll += afterTok
    const t = st.byTool[tool] ||= { calls: 0, optimized: 0, deduped: 0, bytesBefore: 0, bytesAfter: 0, tokSaved: 0 }
    t.calls++; t.bytesBefore += beforeBytes; t.bytesAfter += afterBytes; t.tokSaved += Math.max(0, beforeTok - afterTok)
    if (state === 'optimized') t.optimized++; else if (state === 'deduped') t.deduped++
  }
  return st
}

const sessions = listSessions().sort((a, b) => b.size - a.size)
const argFilter = process.argv.slice(2)
const picked = argFilter.length ? sessions.filter(s => argFilter.some(a => s.id.includes(a))) : sessions.filter(s => s.size < 3_000_000)
const rows = []
for (const s of picked) {
  const t0 = Date.now()
  try {
    const r = evaluateSession(s)
    r.ms = Date.now() - t0
    rows.push(r)
    console.log(`${r.session.slice(0, 30).padEnd(30)} results=${r.toolResults} eligible=${r.textEligible} opt=${r.optimized} dedupe=${r.deduped} tokSaved=${Math.round(r.tokBeforeAll - r.tokAfterAll)} (${(100 * (1 - r.tokAfterAll / Math.max(1, r.tokBeforeAll))).toFixed(1)}%) ${r.ms}ms`)
  } catch (e) {
    console.log('ERR', s.id, e.message)
  }
}
const sum = (k) => rows.reduce((a, r) => a + (r[k] || 0), 0)
const agg = {
  sessions: rows.length, toolResults: sum('toolResults'), textEligible: sum('textEligible'),
  optimized: sum('optimized'), deduped: sum('deduped'), gateRejected: sum('gateRejected'),
  bytesBeforeAll: sum('bytesBeforeAll'), bytesAfterAll: sum('bytesAfterAll'),
  tokBeforeAll: sum('tokBeforeAll'), tokAfterAll: sum('tokAfterAll'),
  optTokBefore: sum('optTokBefore'), optTokAfter: sum('optTokAfter'),
  errorLinesTotal: sum('errorLinesTotal'), errorLinesKept: sum('errorLinesKept'),
  tokensSavedTotal: sum('tokBeforeAll') - sum('tokAfterAll')
}
console.log('\nAGG', JSON.stringify({ ...agg, tokSavedPct: +(100 * (1 - agg.tokAfterAll / Math.max(1, agg.tokBeforeAll))).toFixed(2), optPct: +(100 * (1 - agg.optTokAfter / Math.max(1, agg.optTokBefore))).toFixed(2) }))
const outPath = process.argv[2] && !/^\d/.test(process.argv[2]) ? process.argv[2] : OUT
fs.writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), config: DEFAULTS, aggregate: agg, sessions: rows }, null, 2))
console.log('saved', outPath)
