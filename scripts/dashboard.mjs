#!/usr/bin/env node
/**
 * Local HTML dashboard for dsh-tool-optimizer runtime metadata.
 * Reads stats.json / calls.jsonl / batch-calls.jsonl only; never reads tool content.
 *
 * Usage: node scripts/dashboard.mjs [--dir <tool-optimizer data dir>] [--out <report.html>]
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { summarizeNetSavings } from '../lib/net-savings.js'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const i = args.indexOf('--' + name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const dataDir = arg('dir', path.join(os.homedir(), '.dsh', 'tool-optimizer'))
const outFile = arg('out', path.join(process.cwd(), 'tool-optimizer-dashboard.html'))

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]))
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
function readJsonl(file, limit) {
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    const parsed = []
    for (const line of lines.slice(-limit)) { try { parsed.push(JSON.parse(line)) } catch {} }
    return parsed
  } catch { return [] }
}
function num(n) { return Number(n || 0).toLocaleString('en-US') }
function pct(a, b) { return b > 0 ? Math.max(0, (1 - a / b) * 100).toFixed(1) + '%' : '0.0%' }
function bytes(n) {
  const v = Number(n || 0)
  if (v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(2) + ' MB'
  if (v >= 1024) return (v / 1024).toFixed(1) + ' KB'
  return v + ' B'
}

const stats = readJson(path.join(dataDir, 'stats.json'), {})
const calls = readJsonl(path.join(dataDir, 'calls.jsonl'), 80).reverse()
const batches = readJsonl(path.join(dataDir, 'batch-calls.jsonl'), 30).reverse()
const net = summarizeNetSavings(stats)
const savedBytes = Math.max(0, Number(stats.bytesBefore || 0) - Number(stats.bytesAfter || 0))
const expandCalls = Number(stats.expandCalls || 0)
const optimizedCount = Number(stats.optimized || 0)
const readbackRate = optimizedCount > 0 ? ((expandCalls / optimizedCount) * 100).toFixed(1) + '%' : 'n/a'
const byTool = Object.entries(stats.byTool && typeof stats.byTool === 'object' ? stats.byTool : {})
  .sort((a, b) => (Number(b[1].tokensSavedEst) || 0) - (Number(a[1].tokensSavedEst) || 0))

const cards = [
  ['Optimized', num(stats.optimized), 'reversible rewrites'],
  ['Deduped', num(stats.deduped), 'identical outputs folded'],
  ['Bytes saved', bytes(savedBytes), pct(stats.bytesAfter, stats.bytesBefore) + ' of replaced'],
  ['Est. gross tokens saved', num(net.estimated.grossSavedTokensEst), 'heuristic estimate, not billed tokens'],
  ['Est. net tokens saved', num(net.estimated.netSavedTokensEst), 'gross minus optimizer_expand readback estimate'],
  ['Lossless / normalized / truncated', num(stats.losslessRewrites) + ' / ' + num(stats.lossyNormalized) + ' / ' + num(stats.lossyTruncated), 'lossiness breakdown'],
  ['Hook calls', num(stats.hookCalls), 'seen ' + num(stats.seen) + ' · loads ' + num(stats.loads)],
  ['Policy skips', num(stats.skippedNotAllowed) + ' / ' + num(stats.skippedPolicy), 'not allowed / strict or sensitive'],
  ['Quality / strict', num(stats.qualityRejected) + ' / ' + num(stats.strictSkipped), 'rejected by quality gate / lossless-only tools'],
  ['Budget stubs', num(stats.budgetStubbed), 'over per-result or per-turn token budget'],
  ['Batch calls', num(stats.batchToolCalls), 'executed ' + num(stats.batchExecutedCalls) + ' · retries ' + num(stats.batchRetryCalls) + ' · duplicates ' + num(stats.batchDuplicatesSkipped)],
  ['Readback (optimizer_expand)', num(expandCalls), num(stats.expandLinesReturned) + ' lines · est. ' + num(stats.readbackTokensEst) + ' tokens · approx readback/optimized ' + readbackRate],
]

const skipRows = [
  ['not in allowlist', stats.skippedNotAllowed],
  ['strict / sensitive / preserve', stats.skippedPolicy],
  ['uncertain classification', stats.skippedUncertain],
  ['error result preserved', stats.skippedErrorResult],
  ['failure backoff', stats.skippedFailureBackoff],
  ['skipTools / sensitive name', stats.skippedTool],
  ['media block passthrough', stats.skippedMedia],
  ['non-text / multi-block', stats.skippedNonText],
  ['below minChars', stats.belowMinChars],
  ['no candidate', stats.noCandidate],
  ['ratio rejected', stats.ratioRejected],
  ['min-saving rejected', stats.minSavingRejected],
  ['token gate rejected', stats.tokenRejected],
  ['quality gate rejected', stats.qualityRejected],
  ['strict mode / strictTools skipped', stats.strictSkipped],
  ['budget cap rejected', stats.budgetCapRejected],
  ['too large for spill', stats.skippedTooLarge],
]

const netRows = [
  ['Measured: tool-output bytes saved (bytesBefore - bytesAfter)', num(net.measured.bytesSaved) + ' B', 'measured locally'],
  ['Estimated: gross saved tokens', num(net.estimated.grossSavedTokensEst), 'heuristic estimate (ASCII/3.6 + non-ASCII*0.9)'],
  ['Estimated: optimizer_expand readback tokens', '-' + num(net.estimated.readbackTokensEst), 'heuristic estimate from ' + num(net.estimated.readbackCalls) + ' readback call(s)'],
  ['Estimated: net saved tokens (gross - readback)', num(net.estimated.netSavedTokensEst), 'plugin estimate; not billed tokens'],
  ['Plugin overhead: tool schema + guidance per request', '~' + num(net.pluginOverhead.schemaTokensEstPerRequest), 'per-request estimate; host prompt cache may absorb it, not folded into net'],
  ['Provider billing (API token usage / cost)', 'unavailable', 'this plugin cannot see provider billing; never present these estimates as billed savings'],
]

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>dsh-tool-optimizer dashboard</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f7f9; --card:#ffffff; --text:#1f2937; --muted:#6b7280; --line:#e5e7eb; --accent:#2563eb; --good:#047857; --warn:#b45309; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0f172a; --card:#111827; --text:#e5e7eb; --muted:#9ca3af; --line:#1f2937; --accent:#60a5fa; --good:#34d399; --warn:#fbbf24; } }
  * { box-sizing:border-box; }
  body { margin:0; padding:32px; background:var(--bg); color:var(--text); font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif; }
  main { max-width:1100px; margin:0 auto; }
  h1 { margin:0 0 4px; font-size:24px; } h2 { margin:28px 0 10px; font-size:16px; }
  .muted { color:var(--muted); } .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(210px,1fr)); gap:12px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px 16px; }
  .card .label { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
  .card .value { font-size:22px; font-weight:700; margin:4px 0 2px; } .card .hint { color:var(--muted); font-size:12px; }
  table { width:100%; border-collapse:collapse; background:var(--card); border:1px solid var(--line); border-radius:10px; overflow:hidden; }
  th,td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { font-size:12px; color:var(--muted); font-weight:600; } tr:last-child td { border-bottom:0; }
  .tag { display:inline-block; padding:1px 7px; border-radius:999px; border:1px solid var(--line); font-size:12px; color:var(--muted); }
  .good { color:var(--good); } .warn { color:var(--warn); }
  footer { margin-top:24px; color:var(--muted); font-size:12px; }
  code { font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:12px; }
</style>
</head>
<body>
<main>
  <h1>dsh-tool-optimizer dashboard</h1>
  <div class="muted">Data dir: <code>${esc(dataDir)}</code> · stats updated <code>${esc(stats.updatedAt || 'n/a')}</code> · profile <code>${esc(stats.profile || 'n/a')}</code></div>

  <h2>Summary</h2>
  <section class="grid">
    ${cards.map(([label, value, hint]) => `<div class="card"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div><div class="hint">${esc(hint)}</div></div>`).join('\n    ')}
  </section>

  <h2>Net Savings ledger (measured / estimated / unavailable)</h2>
  <table>
    <thead><tr><th>Line item</th><th>Value</th><th>Basis</th></tr></thead>
    <tbody>${netRows.map(([label, value, basis]) => `<tr><td>${esc(label)}</td><td><strong>${esc(value)}</strong></td><td>${esc(basis)}</td></tr>`).join('')}</tbody>
  </table>

  <h2>By tool</h2>
  <table>
    <thead><tr><th>Tool</th><th>Optimized</th><th>Deduped</th><th>Bytes before</th><th>Bytes after</th><th>Est. tokens saved</th></tr></thead>
    <tbody>
      ${byTool.length ? byTool.map(([tool, e]) => `<tr><td><code>${esc(tool)}</code></td><td>${num(e.optimized)}</td><td>${num(e.deduped)}</td><td>${num(e.bytesBefore)}</td><td>${num(e.bytesAfter)}</td><td class="good">${num(e.tokensSavedEst)}</td></tr>`).join('\n      ') : '<tr><td colspan="6" class="muted">No optimized calls recorded yet.</td></tr>'}
    </tbody>
  </table>

  <h2>Skip reasons</h2>
  <table>
    <thead><tr><th>Reason</th><th>Count</th></tr></thead>
    <tbody>${skipRows.map(([label, value]) => `<tr><td>${esc(label)}</td><td>${num(value)}</td></tr>`).join('')}</tbody>
  </table>

  <h2>Recent optimized calls (metadata only)</h2>
  <table>
    <thead><tr><th>Time</th><th>Tool</th><th>Action</th><th>Kind / lossiness</th><th>Bytes</th><th>Est. tokens saved</th></tr></thead>
    <tbody>
      ${calls.length ? calls.map(c => `<tr><td>${esc(c.ts ? new Date(c.ts).toLocaleString() : '')}</td><td><code>${esc(c.tool)}</code></td><td>${esc(c.action)}</td><td>${esc((c.kind || '') + (c.lossiness ? ' / ' + c.lossiness : ''))}</td><td>${num(c.bytesBefore)} → ${num(c.bytesAfter)}</td><td class="good">${num(c.tokensSaved)}</td></tr>`).join('\n      ') : '<tr><td colspan="6" class="muted">No calls.jsonl entries yet.</td></tr>'}
    </tbody>
  </table>

  <h2>Recent batch audits (metadata only)</h2>
  <table>
    <thead><tr><th>Time</th><th>Batch</th><th>Status</th><th>Total / ok / error / missing / non-text</th><th>Waves / retries / duplicates / skipped</th><th>Error</th></tr></thead>
    <tbody>
      ${batches.length ? batches.map(b => `<tr><td>${esc(b.ts ? new Date(b.ts).toLocaleString() : '')}</td><td><code>${esc(b.batchId || '')}</code></td><td>${esc(b.status || '')}</td><td>${num(b.total)} / ${num(b.ok)} / ${num(b.errors)} / ${num(b.missing)} / ${num(b.nonText)}</td><td>${num(b.waves)} / ${num(b.retries)} / ${num(b.duplicates)} / ${num(b.skipped)}</td><td>${esc(b.error || '')}</td></tr>`).join('\n      ') : '<tr><td colspan="6" class="muted">No batch-calls.jsonl entries yet.</td></tr>'}
    </tbody>
  </table>

  <footer>
    Token numbers are heuristic estimates (ASCII/3.6 + non-ASCII×0.9), not model-tokenizer or billed tokens. The net estimate subtracts optimizer_expand readback tokens from gross savings; plugin schema/guidance overhead is reported per request (host prompt caching may absorb it) and is not folded into the net number. Provider API usage and cost are not visible to this plugin. Metadata only: this dashboard never reads tool output content or spilled originals; retries are counted in batch audits and not folded into token estimates.
  </footer>
</main>
</body>
</html>
`

await fsp.mkdir(path.dirname(outFile), { recursive: true })
await fsp.writeFile(outFile, html, 'utf8')
console.log('dashboard written: ' + outFile)
console.log(JSON.stringify({
  optimized: Number(stats.optimized || 0),
  deduped: Number(stats.deduped || 0),
  bytesSaved: savedBytes,
  tokensSavedEst: Number(stats.tokensSavedEst || 0),
  netSavedTokensEst: net.estimated.netSavedTokensEst,
  readbackTokensEst: net.estimated.readbackTokensEst,
  calls: calls.length,
  batches: batches.length
}, null, 2))
