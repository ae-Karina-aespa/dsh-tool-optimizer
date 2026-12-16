import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { apply } from '../lib/index.js'
import { normalizeConfig } from '../lib/config.js'
import { optimizeBody, detectDelimitedTable } from '../lib/optimize.js'
import { classifyOutput } from '../lib/policy.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function bigLog(lines, errAt) {
  const out = []
  for (let i = 0; i < lines; i++) {
    if (i === errAt) out.push(`2026-12-16 02:00:00 ERROR failed to connect: timeout at step ${i}`)
    else out.push(`2026-12-16 02:00:00 INFO step ${i} ok payload=${'x'.repeat(50)}`)
  }
  return out.join('\n')
}

function csvTable(rows = 300) {
  const out = ['order_id,customer,status,amount_cents,region']
  for (let i = 0; i < rows; i++) {
    out.push('ORD-' + (10000 + i) + ',customer-' + (i % 37) + ',' + (i % 11 === 0 ? 'refunded' : 'paid') + ',' + (1200 + i * 13) + ',region-' + (i % 6))
  }
  return out.join('\n')
}

async function setup(raw = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolopt-v4-'))
  const cfg = {
    batchTool: false,
    ...raw,
    spillDir: raw.spillDir || path.join(dir, 'spill'),
    statsFile: raw.statsFile || path.join(dir, 'stats.json'),
    callLogFile: raw.callLogFile || path.join(dir, 'calls.jsonl'),
    batchLogFile: raw.batchLogFile || path.join(dir, 'batch-calls.jsonl')
  }
  const listeners = {}
  const registered = []
  const ctx = {
    on(event, fn) { listeners[event] = fn },
    get(name) { return name === 'spillStore' ? raw.spillStore : undefined },
    logger: { info() {}, warn() {} },
    effect() {},
    tools: {
      register(def) { registered.push(def) },
      execute: async () => ({ results: [], additionalContexts: [], concluded: false })
    }
  }
  const core = apply(ctx, cfg)
  return { dir, cfg: core.cfg, core, handler: listeners['tools/post-execute'], registered, ctx }
}

async function call(handler, name, text, opts = {}) {
  const exec = {
    name, arguments: opts.args || { cmd: 'echo hi' }, callId: opts.callId || 'c1',
    agent: { session: { header: { id: opts.sessionId || 'sess-v4' } } }
  }
  const result = { content: [{ type: 'text', text }], isError: Boolean(opts.isError) }
  return handler(exec, result, async () => opts.decision || ({ kind: 'accept' }))
}

test('v4 defaults enable expandTool and failureBackoffMs', () => {
  const cfg = normalizeConfig({})
  assert.equal(cfg.expandTool, true)
  assert.equal(cfg.failureBackoffMs, 120000)
})

test('non-JSON bracketed output is not misclassified as structured JSON', () => {
  const t = '[2026-12-17 03:00:00] INFO step 1 ok\n[2026-12-17 03:00:01] INFO step 2 ok\n' + 'x'.repeat(500)
  assert.equal(classifyOutput(t).mode, 'log')
  const bracketText = '[bash] command finished ok\n[bash] next line ok\n' + 'payload '.repeat(200)
  assert.notEqual(classifyOutput(bracketText).mode, 'structured')
})

test('optimizer_expand reads spilled original by id/locator with offset, limit and pattern', async () => {
  const { handler, registered, core } = await setup({ allowAllTools: true })
  const log = bigLog(600, 333)
  const d = await call(handler, 'ops_bash', log)
  assert.ok(d.content && d.content[0].text.startsWith('[tool-optimizer #'))
  const out = d.content[0].text
  const id = out.match(/\[tool-optimizer #([^\]]+)\]/)[1]
  const locator = out.split('完整原文：')[1].split('（')[0].split('\n')[0]
  const expand = registered.find(def => def.name === 'optimizer_expand')
  assert.ok(expand)

  const byId = await expand.execute({ id, offset: 10, limit: 3 }, { callId: 'x' })
  assert.ok(byId.includes('lines 10-12 of 600'))
  assert.ok(byId.includes('INFO step 9 ok'))
  assert.ok(byId.includes('INFO step 10 ok'))

  const byLocator = await expand.execute({ locator, offset: 334, limit: 1 }, { callId: 'x2' })
  assert.ok(byLocator.includes('L334') === false)
  assert.ok(byLocator.includes('ERROR failed to connect: timeout at step 333'))

  const byPattern = await expand.execute({ id, pattern: 'ERROR failed to connect', context: 0, limit: 5 }, { callId: 'x3' })
  assert.ok(byPattern.includes('L334:'))
  assert.ok(byPattern.includes('ERROR failed to connect'))

  const refused = await expand.execute({ locator: 'C:/Windows/win.ini' }, { callId: 'x4' })
  assert.ok(refused.includes('refused'))
  const unknown = await expand.execute({ id: 'nope' }, { callId: 'x5' })
  assert.ok(unknown.includes('unknown id'))

  await core.telemetry.flush()
  assert.ok(core.telemetry.stats.expandCalls >= 5)
  assert.ok(core.telemetry.stats.expandLinesReturned > 0)
})

test('host spillStore failure falls back to local spill file (degradation path)', async () => {
  const store = { async saveText() { throw new Error('disk full') } }
  const { handler } = await setup({ allowAllTools: true, spillStore: store })
  const log = bigLog(600, 333)
  const d = await call(handler, 'ops_bash', log)
  assert.ok(d.content && d.content[0].text.startsWith('[tool-optimizer #'))
  const locator = d.content[0].text.split('完整原文：')[1].split('（')[0].split('\n')[0]
  assert.equal(await fs.readFile(locator, 'utf8'), log)
})

test('failure backoff suppresses lossy optimization in the same session after an error', async () => {
  const { handler, core } = await setup({ allowAllTools: true, failureBackoffMs: 60000 })
  const log = bigLog(600, 333)
  const err = await call(handler, 'ops_bash', log, { isError: true, sessionId: 's1' })
  assert.equal(err.content, undefined)
  const afterError = await call(handler, 'ops_bash', log, { sessionId: 's1' })
  assert.equal(afterError.content, undefined)
  const otherSession = await call(handler, 'ops_bash', log, { sessionId: 's2' })
  assert.ok(otherSession.content && otherSession.content[0].text.startsWith('[tool-optimizer #'))
  await core.telemetry.flush()
  assert.equal(core.telemetry.stats.skippedErrorResult, 1)
  assert.equal(core.telemetry.stats.skippedFailureBackoff, 1)
  assert.equal(core.telemetry.stats.optimized, 1)
})

test('failureBackoffMs=0 disables backoff', async () => {
  const { handler } = await setup({ allowAllTools: true, failureBackoffMs: 0 })
  const log = bigLog(600, 333)
  await call(handler, 'ops_bash', log, { isError: true, sessionId: 's1' })
  const next = await call(handler, 'ops_bash', log, { sessionId: 's1' })
  assert.ok(next.content && next.content[0].text.startsWith('[tool-optimizer #'))
})

test('delimited tables are classified tabular and compressed with row-numbered samples', async () => {
  const csv = csvTable(300)
  const det = detectDelimitedTable(csv)
  assert.ok(det)
  assert.equal(det.delimiter, ',')
  assert.equal(det.columns, 5)
  assert.equal(classifyOutput(csv).mode, 'tabular')
  const cfg = normalizeConfig({ allowAllTools: true })
  const cand = optimizeBody(csv, cfg)
  assert.ok(cand)
  assert.equal(cand.kind, 'table')
  assert.equal(cand.lossiness, 'lossy_truncation')
  assert.ok(cand.body.includes('table row samples'))
  assert.ok(cand.body.includes('[... omitted L'))
  assert.ok(/L\d+: ORD-/.test(cand.body))
  assert.ok(cand.body.includes('order_id,customer'))
  assert.ok(cand.body.includes('ORD-10299'))
  assert.ok(cand.details.omittedStartLine > 1 && cand.details.omittedEndLine < 301)

  const { handler, core } = await setup({ allowAllTools: true })
  const d = await call(handler, 'web_fetch', csv)
  assert.ok(d.content && d.content[0].text.startsWith('[tool-optimizer #'))
  const out = d.content[0].text
  assert.ok(out.includes('有损截断'))
  assert.ok(out.includes('已省略原文 L'))
  await core.telemetry.flush()
  assert.equal(core.telemetry.stats.lossyTruncated, 1)
})

test('dashboard script renders metadata-only HTML with escaped values', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolopt-dash-'))
  const stats = {
    version: 2, updatedAt: '2026-12-17T00:00:00.000Z', optimized: 2, deduped: 1,
    bytesBefore: 1000, bytesAfter: 400, tokensSavedEst: 123, hookCalls: 5, seen: 4, loads: 1,
    skippedNotAllowed: 1, skippedPolicy: 2, skippedErrorResult: 1, skippedFailureBackoff: 0,
    skippedTool: 0, skippedNonText: 0, belowMinChars: 0, noCandidate: 0, ratioRejected: 0,
    minSavingRejected: 0, tokenRejected: 0, skippedTooLarge: 0,
    losslessRewrites: 1, lossyNormalized: 0, lossyTruncated: 1,
    batchToolCalls: 1, batchExecutedCalls: 2, batchPartialErrors: 0,
    byTool: { '<x>': { optimized: 2, deduped: 1, bytesBefore: 1000, bytesAfter: 400, tokensSavedEst: 123 } }
  }
  await fs.writeFile(path.join(dir, 'stats.json'), JSON.stringify(stats), 'utf8')
  await fs.writeFile(path.join(dir, 'calls.jsonl'), JSON.stringify({ ts: 1765929600000, tool: '<x>', action: 'optimized', kind: 'window', lossiness: 'lossy_truncation', bytesBefore: 600, bytesAfter: 200, tokensSaved: 80 }) + '\n', 'utf8')
  await fs.writeFile(path.join(dir, 'batch-calls.jsonl'), JSON.stringify({ ts: 1765929600000, batchId: 'b:1', status: 'ok', total: 2, ok: 2, errors: 0, missing: 0, nonText: 0, error: '' }) + '\n', 'utf8')
  const out = path.join(dir, 'dashboard.html')
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'dashboard.mjs'), '--dir', dir, '--out', out], { encoding: 'utf8' })
  const html = await fs.readFile(out, 'utf8')
  assert.ok(html.includes('dsh-tool-optimizer dashboard'))
  assert.ok(html.includes('&lt;x&gt;'))
  assert.ok(html.includes('600 B'))
  assert.ok(html.includes('heuristic estimate'))
  assert.ok(!html.includes('<script>'))
})
