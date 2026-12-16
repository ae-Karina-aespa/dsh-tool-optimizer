/**
 * End-to-end simulation of dsh-tool-optimizer against real DSH session results.
 * Uses a fake Cordis ctx with the real profile config; exercises apply() ->
 * tools/post-execute hook -> spill -> telemetry (stats.json + calls.jsonl).
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
const args = process.argv.slice(2)
function arg(n, d) { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] ? args[i + 1] : d }
const TURN = arg('turn', '42')
const OUT = arg('out', 'F:/workspace/token-audit/data/sim-' + TURN)
const SHADOW = arg('shadow', 'false') === 'true'
const PLUGIN = arg('plugin', 'source')
const pluginUrl = PLUGIN === 'installed'
  ? 'file:///C:/Users/<user>/.dsh/profiles/desktop/node_modules/dsh-tool-optimizer/lib/index.js'
  : new URL('../local-plugins/dsh-tool-optimizer/lib/index.js', import.meta.url).href
const { apply } = await import(pluginUrl + '?t=' + Date.now())

const ROOT = path.join(os.homedir(), '.dsh', 'sessions')
function* frames(buf) {
  const offs = []
  for (let i = 0; i < buf.length - 4; i++) if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) offs.push(i)
  offs.push(buf.length)
  for (let k = 0; k < offs.length - 1; k++) {
    try { yield zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1])).toString('utf8') } catch {}
  }
}
const events = []
for (const d of fs.readdirSync(ROOT, { withFileTypes: true })) {
  if (!d.isDirectory()) continue
  const base = path.join(ROOT, d.name)
  for (const s of fs.readdirSync(base, { withFileTypes: true })) {
    if (!s.isDirectory()) continue
    const f = path.join(base, s.name, 'session.v4.jsonl.zstd')
    if (!fs.existsSync(f)) continue
    let carry = ''
    for (const chunk of frames(fs.readFileSync(f))) {
      const lines = (carry + chunk).split('\n')
      carry = lines.pop() || ''
      for (const line of lines) {
        if (!line.trim()) continue
        let o
        try { o = JSON.parse(line) } catch { continue }
        if (String(o?.data?.turn) === TURN && o.type) events.push(o)
      }
    }
  }
}
events.sort((a, b) => (a.time || 0) - (b.time || 0))
const calls = new Map()
for (const e of events) if (e.type === 'tool/call') calls.set(e.data.callId, e.data)

await fsp.rm(OUT, { recursive: true, force: true })
await fsp.mkdir(OUT, { recursive: true })
const cfg = {
  enabled: true,
  shadowMode: SHADOW,
  profile: 'balanced',
  batchTool: true,
  batchWorkflowGuidance: true,
  callLog: true,
  statsFile: path.join(OUT, 'stats.json'),
  callLogFile: path.join(OUT, 'calls.jsonl'),
  spillDir: path.join(OUT, 'spill')
}
const listeners = {}
const registered = []
const ctx = {
  on(event, fn) { listeners[event] = fn },
  get() { return undefined },
  logger: { info() {}, warn() {} },
  effect() {},
  tools: {
    register(def) { registered.push(def) },
    execute: async () => ({ results: [], additionalContexts: [], concluded: false })
  }
}
apply(ctx, cfg)
const handler = listeners['tools/post-execute']
const outcomes = []
const spillChecks = []
for (const e of events) {
  if (e.type !== 'tool/result') continue
  const m = e.data.message || {}
  const call = calls.get(m.toolCallId) || {}
  let parsedArgs = {}
  try { parsedArgs = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : (call.arguments || {}) } catch {}
  const exec = {
    name: call.name || 'unknown',
    arguments: parsedArgs,
    callId: call.callId || m.toolCallId || 'call',
    agent: { session: { header: { id: 'sim-turn-' + TURN } } },
    signal: new AbortController().signal
  }
  const content = m.content
  const textBefore = Array.isArray(content) && content.every(b => b && b.type === 'text' && typeof b.text === 'string')
    ? content.map(b => b.text).join('') : undefined
  const decision = await handler(exec, { isError: Boolean(m.isError), content }, async () => ({ kind: 'accept' }))
  const changed = Boolean(decision && decision.content && decision.content[0] && decision.content[0].text)
  let afterText = ''
  if (changed) {
    afterText = decision.content.map(b => b.text || '').join('')
    if (textBefore) {
      const locator = afterText.split('完整原文：')[1]?.split('（')[0]?.split('\n')[0]
      if (locator && spillChecks.length < 5) {
        try {
          const spilled = await fsp.readFile(locator, 'utf8')
          spillChecks.push({ tool: exec.name, locator, exact: spilled === textBefore })
        } catch (err) {
          spillChecks.push({ tool: exec.name, locator, exact: false, error: err.message })
        }
      }
    }
    outcomes.push({ tool: exec.name, charsBefore: textBefore?.length || 0, charsAfter: afterText.length, deduped: afterText.includes('重复输出已折叠') })
  }
}
await new Promise(r => setTimeout(r, 950))
const stats = JSON.parse(await fsp.readFile(cfg.statsFile, 'utf8'))
let callLines = []
try { callLines = (await fsp.readFile(cfg.callLogFile, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse) } catch {}
const result = {
  turn: TURN, shadowMode: SHADOW, registeredTools: registered.map(d => d.name),
  outcomes, spillChecks,
  stats,
  callLogLines: callLines.length,
  actions: callLines.reduce((acc, x) => { acc[x.action] = (acc[x.action] || 0) + 1; return acc }, {})
}
await fsp.writeFile(path.join(OUT, 'summary.json'), JSON.stringify(result, null, 2))
console.log(JSON.stringify({ turn: TURN, shadow: SHADOW, registered: result.registeredTools, outcomes: outcomes.length, spillChecks, stats: {
  loads: stats.loads, hookCalls: stats.hookCalls, seen: stats.seen, optimized: stats.optimized, deduped: stats.deduped,
  belowMinChars: stats.belowMinChars, skippedTool: stats.skippedTool, skippedNonText: stats.skippedNonText,
  noCandidate: stats.noCandidate, ratioRejected: stats.ratioRejected, minSavingRejected: stats.minSavingRejected, tokenRejected: stats.tokenRejected,
  bytesBefore: stats.bytesBefore, bytesAfter: stats.bytesAfter, tokensSavedEst: stats.tokensSavedEst,
  shadowOptimized: stats.shadowOptimized, shadowTokensSavedEst: stats.shadowTokensSavedEst, actions: result.actions
} }, null, 2))
