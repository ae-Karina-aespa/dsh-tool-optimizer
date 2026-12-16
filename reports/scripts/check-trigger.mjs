/**
 * Replay every tool result of a turn through the optimizer's pure logic to see
 * exactly which gate each result stops at (seen / skip / threshold / no-candidate).
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import { normalizeConfig, configForTool, DEFAULTS, PRESETS } from '../local-plugins/dsh-tool-optimizer/lib/config.js'
import { flattenPlainText, estimateTokens, utf8Bytes, optimizeBody } from '../local-plugins/dsh-tool-optimizer/lib/optimize.js'

const args = process.argv.slice(2)
function arg(n, d) { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] ? args[i + 1] : d }
const TURN = arg('turn', '42')
const CFG_FILE = arg('config', '')
const rawCfg = CFG_FILE ? JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')) : {}
const baseCfg = normalizeConfig(rawCfg)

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
const skipSet = new Set(baseCfg.skipTools)
const seen = new Map()
const rows = []
const callNames = new Map()
for (const e of events) if (e.type === 'tool/call') callNames.set(e.data.callId, e.data.name)
for (const e of events) {
  if (e.type === 'tool/result') {
    const m = e.data.message || {}
    const content = m.content
    const text = flattenPlainText(content)
    const tool = callNames.get(m.toolCallId) || e.data.name || m.toolName || '?'
    const cfg = configForTool(baseCfg, tool)
    const isError = Boolean(m.isError)
    let gate = 'eligible'
    if (!baseCfg.enabled) gate = 'disabled'
    else if (!tool) gate = 'no-name'
    else if (skipSet.has(tool)) gate = 'skipTools'
    else if (cfg.enabled === false) gate = 'tool-disabled'
    else if (text === undefined) gate = 'non-text-content'
    else if (text.length === 0) gate = 'empty'
    else if (text.length > cfg.maxSpillBytes) gate = 'too-large'
    else if (text.length < (isError ? cfg.errorMinChars : cfg.minChars)) gate = 'below-minChars'
    let cand = null
    let candLen = 0
    if (gate === 'eligible') {
      cand = optimizeBody(text, cfg)
      if (!cand) gate = 'no-candidate'
      else {
        candLen = utf8Bytes(cand.body) + 280
        if (candLen > utf8Bytes(text) * cfg.keepRatioMax) gate = 'ratio-gate'
        else if (utf8Bytes(text) - candLen < cfg.minSavingChars) gate = 'min-saving-gate'
        else if (estimateTokens(cand.body) + 90 >= estimateTokens(text)) gate = 'token-gate'
        else gate = 'WOULD-OPTIMIZE'
      }
    }
    rows.push({ tool, chars: text === undefined ? -1 : text.length, isError, gate, kind: cand?.kind || '', candLen, sample: text ? text.slice(0, 70).replace(/\s+/g, ' ') : '' })
  }
}
const byGate = {}
const byTool = {}
for (const r of rows) {
  byGate[r.gate] = (byGate[r.gate] || 0) + 1
  const t = byTool[r.tool] || (byTool[r.tool] = { n: 0, chars: 0, max: 0, eligible: 0, would: 0 })
  t.n++; t.chars += Math.max(0, r.chars); t.max = Math.max(t.max, r.chars)
  if (r.gate === 'eligible') t.eligible++
  if (r.gate === 'WOULD-OPTIMIZE') t.would++
}
console.log('TURN', TURN, 'results', rows.length)
console.log('config', JSON.stringify({ enabled: baseCfg.enabled, shadowMode: baseCfg.shadowMode, profile: baseCfg.profile, minChars: baseCfg.minChars, errorMinChars: baseCfg.errorMinChars, budgetChars: baseCfg.budgetChars, minSavingChars: baseCfg.minSavingChars, keepRatioMax: baseCfg.keepRatioMax, skipTools: baseCfg.skipTools, dedupe: baseCfg.dedupe }))
console.log('GATES', JSON.stringify(byGate, null, 2))
console.log('BY TOOL', JSON.stringify(byTool, null, 2))
console.log('TOP 20 LONGEST')
for (const r of rows.sort((a, b) => b.chars - a.chars).slice(0, 20)) {
  console.log(String(r.chars).padStart(6), r.tool.padEnd(18), r.gate.padEnd(16), (r.kind || '').padEnd(10), String(r.candLen).padStart(6), r.sample)
}
