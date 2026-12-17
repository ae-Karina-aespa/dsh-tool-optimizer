import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'
import { normalizeConfig } from '../lib/config.js'
import { classifyOutput, classifyContent } from '../lib/policy.js'
import { routeOutput } from '../lib/router.js'
import { optimizeBody, estimateTokens } from '../lib/optimize.js'
import { createBatchToolDefinition, BATCH_TOOL_NAME } from '../lib/batch-tool.js'
import { summarizeNetSavings, estimateDefinitionTokens } from '../lib/net-savings.js'
import { validateCandidate } from '../lib/quality.js'
import { buildSectionIndex } from '../lib/transforms/window.js'

function bigLog(lines, errAt, variant = 0) {
  const out = []
  for (let i = 0; i < lines; i++) {
    if (i === errAt) out.push(`2026-12-16 02:00:00 ERROR failed to connect: timeout after 30s at module ${i}`)
    else if (i === 0) out.push('## Section 0 overview')
    else if (i === 200) out.push('## Section 1 details v' + variant)
    else if (i === 400) out.push('## Section 2 results v' + variant)
    else out.push(`2026-12-16 02:00:00 INFO step ${i} ok payload=${'x'.repeat(50)} v${variant}`)
  }
  return out.join('\n')
}

async function setup(raw = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolopt-v6-'))
  const registered = []
  const listeners = {}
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
  const core = apply(ctx, {
    batchTool: false,
    ...raw,
    spillDir: raw.spillDir || path.join(dir, 'spill'),
    statsFile: raw.statsFile || path.join(dir, 'stats.json'),
    callLogFile: raw.callLogFile || path.join(dir, 'calls.jsonl'),
    batchLogFile: raw.batchLogFile || path.join(dir, 'batch-calls.jsonl')
  })
  return { dir, cfg: core.cfg, core, handler: listeners['tools/post-execute'], registered, ctx }
}

async function call(handler, name, text, opts = {}) {
  const exec = {
    name, arguments: opts.args || { cmd: 'echo hi' }, callId: opts.callId || 'c1',
    agent: { session: { header: { id: opts.sessionId || 'sess-v6' } } },
    ...(opts.turn !== undefined ? { toolStep: { turn: opts.turn } } : {})
  }
  const content = opts.content || [{ type: 'text', text }]
  const result = { content, isError: Boolean(opts.isError) }
  return handler(exec, result, async () => opts.decision || ({ kind: 'accept' }))
}

const SEARCH_TEXT = Array.from({ length: 14 }, (_, i) =>
  `${i + 1}. Result title ${i + 1}\n   URL: https://example.com/page-${i + 1}\n   Snippet: useful content about topic ${i + 1} ${'x'.repeat(90)}`
).join('\n')

// ---------------- 1. Net Savings Engine ----------------

test('net savings keeps measured / estimated / billing buckets separate and subtracts readback', () => {
  const net = summarizeNetSavings({
    optimized: 2, deduped: 1, bytesBefore: 1000, bytesAfter: 400,
    tokensBeforeEst: 500, tokensAfterEst: 200, tokensSavedEst: 300,
    readbackTokensEst: 80, expandCalls: 1, schemaOverheadTokensEst: 450
  })
  assert.equal(net.measured.bytesSaved, 600)
  assert.equal(net.estimated.grossSavedTokensEst, 300)
  assert.equal(net.estimated.netSavedTokensEst, 220)
  assert.equal(net.pluginOverhead.schemaTokensEstPerRequest, 450)
  assert.equal(net.billing.status, 'unavailable')
  assert.equal(net.billing.apiCost, null)
  assert.equal(net.billing.apiMeteredTokens, null)
  assert.match(net.billing.note, /never present these estimates as billed/)
  assert.ok(net.unattributable.note.length > 0)
  // legacy stats without tokensBefore/After fall back to tokensSavedEst
  const legacy = summarizeNetSavings({ tokensSavedEst: 100, readbackTokensEst: 30 })
  assert.equal(legacy.estimated.grossSavedTokensEst, 100)
  assert.equal(legacy.estimated.netSavedTokensEst, 70)
})

test('plugin records tokens before/after and readback tokens reduce net savings', async () => {
  const { handler, registered, core } = await setup({ allowAllTools: true, minChars: 300, budgetChars: 3000 })
  const log = bigLog(600, 333)
  const d = await call(handler, 'ops_bash', log)
  assert.ok(d.content && d.content[0].text.startsWith('[tool-optimizer #'))
  const out = d.content[0].text
  const id = out.match(/\[tool-optimizer #([^\]]+)\]/)[1]
  await core.telemetry.flush()
  let s = core.telemetry.stats
  assert.equal(s.optimized, 1)
  assert.ok(s.tokensBeforeEst > s.tokensAfterEst && s.tokensAfterEst > 0)
  assert.equal(s.tokensSavedEst, s.tokensBeforeEst - s.tokensAfterEst)
  const beforeReadback = summarizeNetSavings(s)
  assert.equal(beforeReadback.estimated.readbackTokensEst, 0)
  assert.equal(beforeReadback.estimated.netSavedTokensEst, beforeReadback.estimated.grossSavedTokensEst)

  const expand = registered.find(def => def.name === 'optimizer_expand')
  assert.ok(expand)
  const got = await expand.execute({ id, offset: 1, limit: 12 }, { callId: 'x1' })
  assert.match(got, /integrity: sha256 verified/)
  await core.telemetry.flush()
  s = core.telemetry.stats
  assert.ok(s.readbackTokensEst > 0)
  const afterReadback = summarizeNetSavings(s)
  assert.equal(afterReadback.estimated.grossSavedTokensEst, beforeReadback.estimated.grossSavedTokensEst)
  assert.equal(afterReadback.estimated.netSavedTokensEst, afterReadback.estimated.grossSavedTokensEst - s.readbackTokensEst)
  assert.ok(afterReadback.estimated.netSavedTokensEst < afterReadback.estimated.grossSavedTokensEst)
})

test('apply records schema overhead for registered plugin tools', async () => {
  const { registered, core } = await setup({ allowAllTools: true, batchTool: true })
  const names = registered.map(d => d.name)
  assert.ok(names.includes('batch_tools') && names.includes('optimizer_expand'))
  for (const def of registered) assert.ok(estimateDefinitionTokens(def) > 0)
  await core.telemetry.flush()
  const s = core.telemetry.stats
  assert.ok(s.schemaOverheadTokensEst > 0)
  assert.ok(s.schemaByTool.batch_tools > 0)
  assert.ok(s.schemaByTool.optimizer_expand > 0)
  assert.equal(s.schemaOverheadTokensEst, s.schemaByTool.batch_tools + s.schemaByTool.optimizer_expand)
})

// ---------------- 2. Strategy router ----------------

test('strategy router maps each output class to its documented strategy', () => {
  const cfg = normalizeConfig({ allowAllTools: true })
  assert.equal(routeOutput('{"a":1,"b":[2,3]}', cfg).strategy, 'structured-json')
  assert.equal(routeOutput('2026-12-16 02:00:00 INFO step 1 ok\n2026-12-16 02:00:01 INFO done', cfg).strategy, 'log-window')
  assert.equal(routeOutput('just a plain human sentence about a result', cfg).strategy, 'text-denoise-window')
  assert.equal(routeOutput('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@', cfg).strategy, 'strict-passthrough')
  assert.equal(routeOutput('import fs from "node:fs"\nexport function f(x) {\n  const y = x + 1\n  return y\n}\n', cfg).strategy, 'strict-passthrough')
  assert.equal(routeOutput(SEARCH_TEXT, cfg).strategy, 'search-window')

  const fenced = 'Here is a snippet:\n```js\nconst a = 1\n```\nand more prose'
  assert.equal(classifyOutput(fenced).mode, 'strict')
  const strict = routeOutput(fenced, cfg)
  assert.equal(strict.reason, 'uncertain-code-fence')
  assert.equal(strict.strategy, 'strict-passthrough')
  assert.equal(routeOutput(fenced, normalizeConfig({ allowAllTools: true, uncertainSkip: false })).mode, 'text')
  assert.equal(routeOutput(SEARCH_TEXT, normalizeConfig({ allowAllTools: true, searchWindow: false })).strategy, 'text-denoise-window')
})

test('search results keep top-ranked results and mark the omitted line span', () => {
  const cfg = normalizeConfig({ allowAllTools: true, minChars: 200, budgetChars: 1200, maxLineChars: 200, keepRatioMax: 0.85 })
  const cand = optimizeBody(SEARCH_TEXT, cfg)
  assert.ok(cand)
  assert.equal(cand.kind, 'search')
  assert.equal(cand.lossiness, 'lossy_truncation')
  assert.equal(cand.strategy, 'search-window')
  assert.ok(cand.body.includes('search top results'))
  assert.ok(cand.body.includes('Result title 1'))
  assert.ok(!cand.body.includes('Result title 14'))
  assert.ok(cand.details.topResultsKept >= 1 && cand.details.topResultsKept < cand.details.totalResults)
  assert.equal(cand.details.omittedStartLine, (SEARCH_TEXT.split('\n').findIndex(l => l.startsWith(cand.details.topResultsKept + 1 + '. '))) + 1)
  assert.ok(cand.body.includes(`[... omitted L${cand.details.omittedStartLine}-L${cand.details.omittedEndLine}`))
})

test('media content blocks are passed through untouched and counted', async () => {
  const { handler, core } = await setup({ allowAllTools: true })
  assert.equal(classifyContent([{ type: 'image', data: 'abc' }]), 'media')
  const d = await call(handler, 'ops_bash', null, {
    content: [{ type: 'image', data: 'abc' }, { type: 'text', text: 'a caption with words' }]
  })
  assert.equal(d.content, undefined)
  await core.telemetry.flush()
  assert.equal(core.telemetry.stats.skippedMedia, 1)
  assert.equal(core.telemetry.stats.skippedNonText, 1)
  assert.equal(core.telemetry.stats.optimized, 0)
})

test('long windowed outputs carry a line-numbered section index in the header', async () => {
  const idx = buildSectionIndex(['# Title', 'body', '## Section A', 'x', '120. Question'])
  assert.ok(idx.some(e => e.line === 1 && e.title === '# Title'))
  assert.ok(idx.some(e => e.line === 3 && e.title === '## Section A'))
  const { handler } = await setup({
    allowAllTools: true, minChars: 300, budgetChars: 3000,
    indexThresholdChars: 1000, headLines: 30, tailLines: 15, maxErrorLines: 10, maxLineChars: 200
  })
  const log = bigLog(600, 333)
  const d = await call(handler, 'ops_bash', log)
  const out = d.content && d.content[0].text
  assert.ok(out && out.startsWith('[tool-optimizer #'))
  assert.ok(out.includes('原文结构索引'))
  assert.ok(out.includes('L1 ## Section 0 overview'))
  assert.ok(out.includes('L201 ## Section 1 details'))
})

// ---------------- 3. Token budgets ----------------

test('maxResultTokens enforces a per-result cap via a budget stub with index', async () => {
  const { handler, core, cfg } = await setup({
    allowAllTools: true, minChars: 300, budgetChars: 4000, maxResultTokens: 400,
    indexThresholdChars: 1000, headLines: 30, tailLines: 15, maxErrorLines: 10, maxLineChars: 200
  })
  const log = bigLog(600, 333)
  const d = await call(handler, 'ops_bash', log)
  assert.ok(d.content && d.content[0].text.startsWith('[tool-optimizer #'))
  const out = d.content[0].text
  assert.match(out, /输出超出单次结果 Token 上限（400）/)
  assert.ok(out.includes('索引：') && out.includes('optimizer_expand'))
  assert.ok(estimateTokens(out) <= 400, 'stub tokens ' + estimateTokens(out))
  const locator = out.split('完整原文：')[1].split('（')[0].split('\n')[0]
  assert.equal(await fs.readFile(locator, 'utf8'), log)
  await core.telemetry.flush()
  const s = core.telemetry.stats
  assert.equal(s.budgetStubbed, 1)
  assert.equal(s.optimized, 1)
  assert.equal(s.lossyTruncated, 1)
  assert.equal(s.budgetCapRejected, 0)
  const logLines = (await fs.readFile(cfg.callLogFile, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(logLines[0].action, 'budget-stub')
})

test('maxTurnOutputTokens stubs later results in the same turn and keeps other turns unaffected', async () => {
  const { handler, core } = await setup({
    allowAllTools: true, minChars: 300, budgetChars: 1000,
    maxTurnOutputTokens: 700, indexThresholdChars: 1000, headLines: 30, tailLines: 15,
    maxErrorLines: 10, maxLineChars: 200, dedupe: false
  })
  const first = await call(handler, 'ops_bash', bigLog(600, 333, 1), { turn: 1 })
  assert.ok(first.content && first.content[0].text.startsWith('[tool-optimizer #'))
  assert.ok(!first.content[0].text.includes('超出本轮工具输出预算'))

  const second = await call(handler, 'ops_bash', bigLog(600, 334, 2), { turn: 1 })
  assert.ok(second.content && second.content[0].text.startsWith('[tool-optimizer #'))
  assert.match(second.content[0].text, /输出超出本轮工具输出预算（700）/)
  assert.ok(second.content[0].text.includes('optimizer_expand'))

  const otherTurn = await call(handler, 'ops_bash', bigLog(600, 335, 3), { turn: 2 })
  assert.ok(otherTurn.content && otherTurn.content[0].text.startsWith('[tool-optimizer #'))
  assert.ok(!otherTurn.content[0].text.includes('超出本轮工具输出预算'))

  await core.telemetry.flush()
  assert.equal(core.telemetry.stats.budgetStubbed, 1)
  assert.equal(core.telemetry.stats.optimized, 3)
})

test('repeated calls to the same tool add a reminder note after threshold', async () => {
  const { handler, core } = await setup({
    allowAllTools: true, minChars: 300, budgetChars: 3000, repeatToolWarnAfter: 2,
    minSavingChars: 200, maxLineChars: 200, headLines: 30, tailLines: 15, maxErrorLines: 10, dedupe: false
  })
  await call(handler, 'ops_bash', bigLog(600, 333, 1), { args: { cmd: 'one' } })
  const second = await call(handler, 'ops_bash', bigLog(600, 334, 2), { args: { cmd: 'two' } })
  assert.ok(second.content && second.content[0].text.includes('提示：本会话已调用 ops_bash 2 次'))
  await core.telemetry.flush()
  assert.equal(core.telemetry.stats.repeatToolNotices, 1)
})

// ---------------- 4. Batch scheduling ----------------

function batchCtx(responder) {
  const requests = []
  const tracks = []
  const audits = []
  const ctx = {
    tools: {
      execute: async (req) => {
        requests.push(req)
        return responder(req, requests.length)
      }
    }
  }
  return { ctx, requests, tracks, audits }
}

test('dependsOn runs dependent calls in a later wave and returns results in model order', async () => {
  const { ctx, requests, tracks, audits } = batchCtx(async (req) => ({
    results: req.calls.map(c => ({ callId: c.id, result: { content: [{ type: 'text', text: 'out:' + c.name + ':' + c.arguments }] } })),
    additionalContexts: [], concluded: false
  }))
  const def = createBatchToolDefinition(
    normalizeConfig({ batchAllowedTools: ['ops_glob', 'ops_grep'] }), ctx,
    (f, d) => tracks.push([f, d]), { noteBatch: e => audits.push(e) })
  const out = await def.execute({ calls: [
    { tool: 'ops_glob', arguments: { pattern: '*.js' } },
    { tool: 'ops_grep', arguments: { pattern: 'TODO' }, dependsOn: [1] },
    { tool: 'ops_glob', arguments: { pattern: '*.md' } }
  ] }, { callId: 'c-dep', signal: new AbortController().signal })
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0].calls.map(c => c.name), ['ops_glob', 'ops_glob'])
  assert.deepEqual(requests[1].calls.map(c => c.name), ['ops_grep'])
  const i1 = out.indexOf('[1] ops_glob -> OK')
  const i2 = out.indexOf('[2] ops_grep -> OK')
  const i3 = out.indexOf('[3] ops_glob -> OK')
  assert.ok(i1 >= 0 && i2 > i1 && i3 > i2, out)
  assert.ok(out.includes('waves=2'))
  assert.ok(tracks.some(([f, d]) => f === 'batchWaves' && d === 1))
  assert.equal(tracks.filter(([f]) => f === 'batchWaves').length, 2)
  assert.ok(tracks.some(([f, d]) => f === 'batchSavedRoundTrips' && d === 2))
  assert.ok(tracks.some(([f]) => f === 'batchOutputBytes'))
  assert.ok(tracks.some(([f]) => f === 'batchOutputTokensEst'))
  const entry = audits[audits.length - 1]
  assert.equal(entry.status, 'ok')
  assert.equal(entry.waves, 2)
  assert.equal(entry.savedRoundTrips, 2)
  assert.ok(entry.outputBytes > 0 && entry.outputTokensEst > 0)
  assert.ok(entry.durationMs >= 0)
  assert.ok(!JSON.stringify(entry).includes('out:ops_glob'))
})

test('dependency cycles reject precheck and execute nothing', async () => {
  const { ctx, requests } = batchCtx(async () => ({ results: [] }))
  const def = createBatchToolDefinition(normalizeConfig({ batchAllowedTools: ['ops_glob'] }), ctx)
  const out = await def.execute({ calls: [
    { tool: 'ops_glob', arguments: { pattern: 'a' }, dependsOn: [2] },
    { tool: 'ops_glob', arguments: { pattern: 'b' }, dependsOn: [1] }
  ] }, { callId: 'c-cycle' })
  assert.match(out, /rejected \(nothing was executed\)/)
  assert.match(out, /dependency cycle/)
  assert.equal(requests.length, 0)
})

test('duplicate calls execute once and later copies reference the first result', async () => {
  const { ctx, requests, tracks, audits } = batchCtx(async (req) => ({
    results: req.calls.map(c => ({ callId: c.id, result: { content: [{ type: 'text', text: 'ok:' + c.arguments }] } })),
    additionalContexts: [], concluded: false
  }))
  const def = createBatchToolDefinition(
    normalizeConfig({ batchAllowedTools: ['ops_glob'] }), ctx,
    (f, d) => tracks.push([f, d]), { noteBatch: e => audits.push(e) })
  const out = await def.execute({ calls: [
    { tool: 'ops_glob', arguments: { pattern: 'a' } },
    { tool: 'ops_glob', arguments: { pattern: 'a' } },
    { tool: 'ops_glob', arguments: { pattern: 'b' } }
  ] }, { callId: 'c-dup' })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].calls.length, 2)
  assert.ok(out.includes('[1] ops_glob -> OK'))
  assert.ok(out.includes('[2] ops_glob -> DUPLICATE of [1] (not executed; reuse result [1])'))
  assert.ok(out.includes('[3] ops_glob -> OK'))
  assert.ok(tracks.some(([f, d]) => f === 'batchDuplicatesSkipped' && d === 1))
  const entry = audits[audits.length - 1]
  assert.equal(entry.duplicates, 1)
  assert.equal(entry.calls[1].status, 'duplicate')
  assert.equal(entry.calls[1].duplicateOf, 1)
})

test('failed read-only sub-call retries independently and succeeds on retry', async () => {
  let webAttempts = 0
  const { ctx, requests, tracks, audits } = batchCtx(async (req) => {
    const results = req.calls.map(c => {
      if (c.name === 'web_fetch') {
        webAttempts++
        if (webAttempts === 1) return { callId: c.id, result: { isError: true, content: [{ type: 'text', text: 'first failure' }] } }
        return { callId: c.id, result: { content: [{ type: 'text', text: 'recovered after retry' }] } }
      }
      return { callId: c.id, result: { content: [{ type: 'text', text: 'ok ' + c.name }] } }
    })
    return { results, additionalContexts: [], concluded: false }
  })
  const def = createBatchToolDefinition(
    normalizeConfig({ batchAllowedTools: ['web_fetch', 'ops_glob'], batchMaxRetries: 1 }), ctx,
    (f, d) => tracks.push([f, d]), { noteBatch: e => audits.push(e) })
  const out = await def.execute({ calls: [
    { tool: 'web_fetch', arguments: { url: 'https://example.com' } },
    { tool: 'ops_glob', arguments: { pattern: '*.*' } }
  ] }, { callId: 'c-retry' })
  assert.equal(requests.length, 2)
  assert.equal(requests[1].calls.length, 1)
  assert.equal(requests[1].calls[0].name, 'web_fetch')
  assert.ok(out.includes('[1] web_fetch -> OK'))
  assert.ok(out.includes('recovered after retry'))
  assert.ok(out.includes('[2] ops_glob -> OK'))
  assert.ok(out.includes('retries=1'))
  assert.ok(tracks.some(([f]) => f === 'batchRetryCalls'))
  const entry = audits[audits.length - 1]
  assert.equal(entry.retries, 1)
  assert.equal(entry.calls[0].retries, 1)
})

test('side-effecting sub-calls are not retried unless explicitly allowed', async () => {
  const { ctx, requests } = batchCtx(async (req) => ({
    results: req.calls.map(c => ({ callId: c.id, result: { isError: true, content: [{ type: 'text', text: 'boom' }] } })),
    additionalContexts: [], concluded: false
  }))
  const def = createBatchToolDefinition(
    normalizeConfig({ batchAllowedTools: ['ops_bash'], batchMaxRetries: 2 }), ctx)
  const out = await def.execute({ calls: [{ tool: 'ops_bash', arguments: { cmd: 'false' } }] }, { callId: 'c-noretry' })
  assert.equal(requests.length, 1)
  assert.ok(out.includes('[1] ops_bash -> ERROR'))
})

test('a call whose dependency failed is skipped without execution', async () => {
  const { ctx, requests, tracks, audits } = batchCtx(async (req) => ({
    results: req.calls.map(c => c.name === 'ops_glob'
      ? { callId: c.id, result: { isError: true, content: [{ type: 'text', text: 'glob failed' }] } }
      : { callId: c.id, result: { content: [{ type: 'text', text: 'ok' }] } }),
    additionalContexts: [], concluded: false
  }))
  const def = createBatchToolDefinition(
    normalizeConfig({ batchAllowedTools: ['ops_glob', 'ops_grep'] }), ctx,
    (f, d) => tracks.push([f, d]), { noteBatch: e => audits.push(e) })
  const out = await def.execute({ calls: [
    { tool: 'ops_glob', arguments: { pattern: 'a' } },
    { tool: 'ops_grep', arguments: { pattern: 'x' }, dependsOn: [1] }
  ] }, { callId: 'c-skip' })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].calls.length, 1)
  assert.ok(out.includes('[1] ops_glob -> ERROR'))
  assert.ok(out.includes('[2] ops_grep -> SKIPPED (dependency #1 failed; not executed)'))
  assert.ok(tracks.some(([f, d]) => f === 'batchDependencySkips' && d === 1))
  const entry = audits[audits.length - 1]
  assert.equal(entry.skipped, 1)
  assert.equal(entry.calls[1].status, 'skipped_dependency')
  assert.equal(entry.calls[1].skippedDependency, 1)
})

// ---------------- 5. Quality protection + strict mode ----------------

test('strictTools allows only lossless rewrites and suppresses dedupe', async () => {
  const { handler, core } = await setup({ allowAllTools: true, strictTools: ['ops_bash'], minChars: 300 })
  const log = bigLog(600, 333)
  const lossy = await call(handler, 'ops_bash', log)
  assert.equal(lossy.content, undefined)

  const rows = Array.from({ length: 80 }, (_, i) => ({ id: i, name: 'row ' + i, payload: 'value-' + i + '-' + 'x'.repeat(12) }))
  const json = JSON.stringify(rows, null, 2)
  const first = await call(handler, 'ops_bash', json, { args: { cmd: 'json' } })
  assert.ok(first.content && first.content[0].text.startsWith('[tool-optimizer #'))
  assert.ok(first.content[0].text.includes('无损重编码'))
  const second = await call(handler, 'ops_bash', json, { args: { cmd: 'json' } })
  assert.ok(second.content && !second.content[0].text.includes('重复输出已折叠'))
  await core.telemetry.flush()
  assert.equal(core.telemetry.stats.strictSkipped, 1)
  assert.equal(core.telemetry.stats.deduped, 0)
  assert.ok(core.telemetry.stats.losslessRewrites >= 2)
})

test('strictMode global disables all lossy optimization', async () => {
  const { handler, core } = await setup({ allowAllTools: true, strictMode: true, minChars: 300 })
  const d = await call(handler, 'ops_bash', bigLog(600, 333))
  assert.equal(d.content, undefined)
  await core.telemetry.flush()
  assert.equal(core.telemetry.stats.strictSkipped, 1)
  assert.equal(core.telemetry.stats.optimized, 0)
})

test('quality gate rejects candidates that drop strong error lines by default', async () => {
  const lines = []
  for (let i = 0; i < 420; i++) {
    if (i > 30 && i < 390 && i % 40 === 20) lines.push(`2026-12-16 02:00:00 ERROR database migration failed at step ${i}`)
    else lines.push(`2026-12-16 02:00:00 INFO step ${i} ok payload=${'x'.repeat(30)}`)
  }
  const log = lines.join('\n')
  const cfg = normalizeConfig({
    allowAllTools: true, minChars: 300, budgetChars: 1000, headLines: 10, tailLines: 5,
    maxErrorLines: 2, maxLineChars: 200, keepRatioMax: 0.85
  })
  const cand = optimizeBody(log, cfg)
  assert.ok(cand, 'expected a window candidate')
  assert.ok(cand.details.errorLinesDropped > 0)
  const blocked = validateCandidate(log, cand, cfg)
  assert.equal(blocked.ok, false)
  assert.ok(blocked.issues.includes('dropped-errors'), blocked.issues.join(','))
  const allowed = validateCandidate(log, cand, { ...cfg, allowOmittedErrors: true })
  assert.equal(allowed.ok, true, allowed.issues.join(','))

  const a = await setup({ allowAllTools: true, minChars: 300, budgetChars: 1000, headLines: 10, tailLines: 5, maxErrorLines: 2, maxLineChars: 200, keepRatioMax: 0.85 })
  const d = await call(a.handler, 'ops_bash', log)
  assert.equal(d.content, undefined)
  await a.core.telemetry.flush()
  assert.equal(a.core.telemetry.stats.qualityRejected, 1)
  assert.equal(a.core.telemetry.stats.optimized, 0)

  const b = await setup({ allowAllTools: true, minChars: 300, budgetChars: 1000, headLines: 10, tailLines: 5, maxErrorLines: 2, maxLineChars: 200, keepRatioMax: 0.85, allowOmittedErrors: true })
  const allowedDecision = await call(b.handler, 'ops_bash', log)
  assert.ok(allowedDecision.content && allowedDecision.content[0].text.startsWith('[tool-optimizer #'))
  assert.ok(allowedDecision.content[0].text.includes('strong error line(s)'))
})

test('spilled originals carry a sha256 sidecar and optimizer_expand rejects tampering', async () => {
  const { handler, registered, core, cfg } = await setup({ allowAllTools: true, minChars: 300, budgetChars: 3000 })
  const log = bigLog(600, 333)
  const d = await call(handler, 'ops_bash', log)
  const out = d.content[0].text
  const id = out.match(/\[tool-optimizer #([^\]]+)\]/)[1]
  const locator = out.split('完整原文：')[1].split('（')[0].split('\n')[0]
  const meta = JSON.parse(await fs.readFile(locator + '.meta.json', 'utf8'))
  assert.match(meta.sha256, /^[0-9a-f]{64}$/)
  assert.equal(meta.tool, 'ops_bash')

  const expand = registered.find(def => def.name === 'optimizer_expand')
  const byId = await expand.execute({ id, offset: 1, limit: 3 }, { callId: 'x1' })
  assert.match(byId, /integrity: sha256 verified/)
  const byLocator = await expand.execute({ locator, offset: 1, limit: 2 }, { callId: 'x2' })
  assert.match(byLocator, /integrity: sha256 verified/)

  await fs.writeFile(locator, log + '\nTAMPERED', 'utf8')
  const tampered = await expand.execute({ id, offset: 1, limit: 3 }, { callId: 'x3' })
  assert.match(tampered, /integrity check failed/)
  assert.match(tampered, /sha256 mismatch/)
  assert.ok(!tampered.includes('INFO step 0'))
  await core.telemetry.flush()
  assert.ok(cfg.spillDir)
})

test('quality gate validates lossless JSON field coverage', () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({
    id: i, name: 'row-' + i, ok: i % 2 === 0, score: i * 3, tag: 'tag-' + (i % 7)
  }))
  const raw = JSON.stringify(rows, null, 2)
  const compact = JSON.stringify(rows)
  const cfg = normalizeConfig({ allowAllTools: true, jsonTable: true })
  const cand = optimizeBody(raw, cfg)
  assert.ok(cand)
  assert.equal(cand.lossiness, 'lossless')
  assert.equal(validateCandidate(raw, cand, cfg).ok, true)

  // json-min rule: exact raw whitespace-stripped output, tamper detected
  const minGood = { body: compact, kind: 'json-min', lossiness: 'lossless', details: {} }
  assert.equal(validateCandidate(raw, minGood, cfg).ok, true)
  const minBad = { body: compact.replace('"row-0"', '"row-X"'), kind: 'json-min', lossiness: 'lossless', details: {} }
  assert.equal(validateCandidate(raw, minBad, cfg).ok, false)

  // json-table rule: every column and row must survive
  assert.equal(cand.kind, 'json-table')
  const droppedRow = { ...cand, body: cand.body.split('\n').slice(0, -1).join('\n') }
  const badTable = validateCandidate(raw, droppedRow, cfg)
  assert.equal(badTable.ok, false)
  assert.ok(badTable.issues.includes('json-table-row-count') || badTable.issues.includes('json-table-lines'), badTable.issues.join(','))
  const droppedCol = { ...cand, body: cand.body.replace('; columns(5): id | name', '; columns(5): id | nameX') }
  const badCol = validateCandidate(raw, droppedCol, cfg)
  assert.equal(badCol.ok, false)
  assert.ok(badCol.issues.some(i => i.startsWith('json-table-missing-col:')), badCol.issues.join(','))
})

test('batch guidance derives pwsh example from actual allowlist (default excludes shell)', () => {
  const ctx = { tools: { execute: async () => ({ results: [] }) } }
  const def = createBatchToolDefinition(normalizeConfig({}), ctx, () => {}, {})
  // Default allowlist must not advertise shell or legacy ops_* names anywhere in prompt text.
  assert.equal(def.description.includes('pwsh'), false, def.description)
  assert.equal((def.guidance?.text || '').includes('pwsh'), false, def.guidance?.text)
  assert.equal(def.description.includes('ops_bash'), false, def.description)
  // But the safe read-only examples that ARE allowed must still be present.
  assert.ok(def.description.includes('glob'), def.description)
})

test('batch guidance includes pwsh example only when shell is batchable', () => {
  const ctx = { tools: { execute: async () => ({ results: [] }) } }
  const cfg = normalizeConfig({
    allowTools: ['web_fetch', 'web_search', 'pwsh'],
    batchAllowedTools: ['pwsh', 'glob', 'web_fetch']
  })
  const def = createBatchToolDefinition(cfg, ctx, () => {}, {})
  assert.ok(def.description.includes('pwsh'), def.description)
  assert.ok((def.guidance?.text || '').includes('pwsh'), def.guidance?.text)
  const m = def.description.match(/Batchable allowlist: (.*?)\./)
  assert.ok(m && m[1].includes('pwsh'), m && m[1])
})

test('batch guidance example never lists a tool outside the allowlist', () => {
  const ctx = { tools: { execute: async () => ({ results: [] }) } }
  const cfg = normalizeConfig({ batchAllowedTools: ['grep', 'web_search'] })
  const def = createBatchToolDefinition(cfg, ctx, () => {}, {})
  const ex = def.description.match(/\(e\.g\. (.*?)\)/)
  assert.ok(ex, def.description)
  assert.ok(ex[1].includes('grep') && ex[1].includes('web_search'), ex[1])
  assert.equal(ex[1].includes('pwsh'), false, ex[1])
  assert.equal(ex[1].includes('glob'), false, ex[1])
})
