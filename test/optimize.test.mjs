import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  estimateTokens, flattenPlainText, stableStringify, denoise, jsonTable,
  tryJsonCompact, optimizeBody
} from '../lib/optimize.js'
import { apply, applyCore } from '../lib/index.js'
import { createBatchToolDefinition } from '../lib/batch-tool.js'
import { normalizeConfig, configForTool } from '../lib/config.js'

const BASE_CFG = {
  enabled: true,
  allowAllTools: true,
  batchTool: false,
  expandTool: false,
  dedupe: true,
  dedupeTtlMs: 600000,
  minChars: 300,
  errorMinChars: 400,
  budgetChars: 3000,
  headLines: 30,
  tailLines: 15,
  maxErrorLines: 10,
  maxLineChars: 200,
  minSavingChars: 200,
  keepRatioMax: 0.75,
  maxSpillBytes: 4000000,
  denoise: true,
  jsonCompact: true,
  jsonTable: true,
  skipTools: ['read', 'write', 'edit', 'apply_patch', 'read_image']
}

function bigLog(lines, errAt) {
  const out = []
  for (let i = 0; i < lines; i++) {
    if (i === errAt) out.push(`2026-12-16 02:00:00 ERROR failed to connect: timeout after 30s at module ${i}`)
    else out.push(`2026-12-16 02:00:00 INFO step ${i} ok payload=${'x'.repeat(50)}`)
  }
  return out.join('\n')
}

async function setup(extra = {}, spillStore) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolopt-'))
  const cfg = { ...BASE_CFG, spillDir: path.join(dir, 'spill'), statsFile: path.join(dir, 'stats.json'), ...extra }
  const listeners = {}
  const ctx = {
    on(event, fn) { listeners[event] = fn },
    get(name) { return name === 'spillStore' ? spillStore : undefined },
    logger: { info() {}, warn() {} },
    effect(fn) { const dispose = fn(); this._dispose = dispose }
  }
  apply(ctx, cfg)
  assert.equal(typeof listeners['tools/post-execute'], 'function')
  return { ctx, cfg, handler: listeners['tools/post-execute'], dir }
}

async function call(handler, name, text, opts = {}) {
  const exec = { name, arguments: opts.args || { cmd: 'echo hi' }, callId: 'c1', agent: { session: { header: { id: opts.sessionId || 'sess-1' } } } }
  const result = { content: [{ type: 'text', text }], isError: Boolean(opts.isError) }
  const next = opts.next || (async () => ({ kind: 'accept' }))
  return handler(exec, result, next)
}

test('estimateTokens prefers CJK weighting over ASCII', () => {
  assert.ok(estimateTokens('中文中文中文') > estimateTokens('abcdefghijkl'))
  assert.ok(estimateTokens('1234567890') > estimateTokens('12345'))
})

test('stableStringify sorts keys', () => {
  assert.equal(stableStringify({ b: 1, a: [2, { y: 1, x: 2 }] }), '{"a":[2,{"x":2,"y":1}],"b":1}')
})

test('flattenPlainText only accepts a single text block (no concatenation)', () => {
  assert.equal(flattenPlainText([{ type: 'text', text: 'a' }, { type: 'image' }]), undefined)
  assert.equal(flattenPlainText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), undefined)
  assert.equal(flattenPlainText([{ type: 'text', text: 'only block' }]), 'only block')
})

test('denoise strips ANSI, collapses CR progress, blank runs and repeated lines', () => {
  const input = '\x1b[31mred\x1b[0m\n\n\n\n\nline\n\r0%\r50%\r100%\n----\n' + 'same-line-value\n'.repeat(6)
  const out = denoise(input)
  assert.ok(!out.text.includes('\x1b'))
  assert.ok(out.text.includes('red'))
  assert.ok(out.text.includes('100%') && !out.text.includes('50%'))
  assert.ok(out.text.includes('previous line repeated 5 more times'))
  assert.ok(!out.text.includes('\n\n\n\n'))
})

test('jsonTable is lossless JSON-literal TSV', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: i, name: 'name-' + i, ok: i % 2 === 0, note: i % 5 === 0 ? null : 'x\ty' }))
  const table = jsonTable(rows)
  assert.ok(table)
  const lines = table.split('\n')
  assert.equal(lines.length, 31)
  const header = lines[0]
  const cols = header.split('columns(4): ')[1].split(';')[0].split(' | ')
  assert.deepEqual(cols, ['id', 'name', 'ok', 'note'])
  const parsed = lines.slice(1).map(l => {
    const cells = l.split('\t').map(JSON.parse)
    return Object.fromEntries(cols.map((c, i) => [c, cells[i]]))
  })
  assert.equal(parsed[0].name, 'name-0')
  assert.equal(parsed[0].note, null)
  assert.equal(parsed[1].note, 'x\ty')
  assert.equal(parsed[29].ok, false)
})

test('tryJsonCompact picks lossless table for uniform arrays', () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({ id: i, title: 'item title ' + i, status: 'ok', score: i * 2 }))
  const c = tryJsonCompact(JSON.stringify(rows, null, 2), { jsonTable: true })
  assert.ok(c)
  assert.equal(c.kind, 'json-table')
  assert.equal(c.lossless, true)
  assert.ok(c.text.length < JSON.stringify(rows, null, 2).length)
})

test('optimizeBody windows a large log and keeps error lines', () => {
  const log = bigLog(500, 250)
  const cand = optimizeBody(log, BASE_CFG)
  assert.ok(cand)
  assert.ok(cand.body.length <= BASE_CFG.budgetChars + 100)
  assert.ok(cand.body.includes('ERROR failed to connect'))
  assert.ok(cand.body.includes('lines /'))
  assert.ok(cand.body.length < log.length * 0.2)
})

test('plugin compresses large tool output and spills the exact original', async () => {
  const { handler } = await setup()
  const log = bigLog(600, 333)
  const decision = await call(handler, 'ops_bash', log)
  assert.equal(decision.kind, 'accept')
  const out = decision.content[0].text
  assert.ok(out.startsWith('[tool-optimizer #'))
  assert.ok(out.includes('ERROR failed to connect'))
  assert.ok(out.includes('完整原文：'))
  const locator = out.split('完整原文：')[1].split('（')[0].split('\n')[0]
  const spilled = await fs.readFile(locator, 'utf8')
  assert.equal(spilled, log)
})

test('second identical output within TTL is folded to a stub', async () => {
  const { handler } = await setup()
  const log = bigLog(600, 333)
  const first = await call(handler, 'ops_bash', log)
  assert.ok(first.content[0].text.startsWith('[tool-optimizer #'))
  const second = await call(handler, 'ops_bash', log)
  assert.ok(second.content[0].text.includes('重复输出已折叠'))
  assert.ok(second.content[0].text.length < 600)
  const third = await call(handler, 'ops_bash', log, { args: { cmd: 'echo different' } })
  assert.ok(!third.content[0].text.includes('重复输出已折叠'))
})

test('skip tools, small outputs, errors freshness and value decisions pass through', async () => {
  const { handler } = await setup()
  const log = bigLog(600, 333)
  const readOut = await call(handler, 'read', log)
  assert.equal(readOut.content, undefined)
  assert.equal(readOut.kind, 'accept')

  const small = await call(handler, 'ops_bash', 'short output')
  assert.equal(small.content, undefined)

  const valDecision = await call(handler, 'ops_bash', log, { next: async () => ({ kind: 'accept', value: { ok: true } }) })
  assert.ok(Object.prototype.hasOwnProperty.call(valDecision, 'value'))
  assert.equal(valDecision.content, undefined)
})

test('spill failure leaves output untouched', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolopt-bad-'))
  const blocker = path.join(dir, 'blocker')
  await fs.writeFile(blocker, 'x')
  const { handler } = await setup({ spillDir: blocker, statsFile: path.join(dir, 'stats.json') })
  const log = bigLog(600, 333)
  const decision = await call(handler, 'ops_bash', log)
  assert.equal(decision.content, undefined)
})

test('prefers injected spillStore when available', async () => {
  const saved = []
  const store = {
    async saveText(input) {
      saved.push(input)
      return { locator: 'virtual://spill/abc.txt', retrievalHint: 'Use read on this path.' }
    }
  }
  const { handler } = await setup({}, store)
  const log = bigLog(600, 333)
  const decision = await call(handler, 'ops_bash', log)
  assert.ok(decision.content[0].text.includes('virtual://spill/abc.txt'))
  assert.equal(saved.length, 1)
  assert.equal(saved[0].content, log)
  assert.equal(saved[0].owner.sessionId, 'sess-1')
  assert.equal(saved[0].source.kind, 'tool')
})

test('stats file accumulates after debounce', async () => {
  const { handler, cfg } = await setup()
  const log = bigLog(600, 333)
  await call(handler, 'ops_bash', log)
  await new Promise(r => setTimeout(r, 950))
  const stats = JSON.parse(await fs.readFile(cfg.statsFile, 'utf8'))
  assert.equal(stats.optimized, 1)
  assert.ok(stats.tokensSavedEst > 0)
  assert.equal(stats.byTool.ops_bash.optimized, 1)
})

test('strong failure lines win the error budget over noisy mentions', () => {
  const lines = []
  for (let i = 0; i < 500; i++) {
    if (i > 50 && i < 400) lines.push(`INFO error handling failure code line ${i} ${'y'.repeat(30)}`)
    else if (i === 420) lines.push('FATAL: real database migration failed at step 7')
    else lines.push(`INFO working line ${i} ${'z'.repeat(40)}`)
  }
  const cfg = { ...BASE_CFG, maxErrorLines: 3 }
  const cand = optimizeBody(lines.join('\n'), cfg)
  assert.ok(cand)
  assert.ok(cand.body.includes('FATAL: real database migration failed at step 7'))
})

test('shadowMode reports would-be savings without changing output or spilling', async () => {
  const { handler, cfg } = await setup({ shadowMode: true })
  const log = bigLog(600, 333)
  const first = await call(handler, 'ops_bash', log)
  assert.equal(first.content, undefined)
  const second = await call(handler, 'ops_bash', log)
  assert.equal(second.content, undefined)
  await new Promise(r => setTimeout(r, 950))
  const stats = JSON.parse(await fs.readFile(cfg.statsFile, 'utf8'))
  assert.ok(stats.shadowOptimized >= 1)
  assert.ok(stats.shadowDeduped >= 1)
  assert.ok(stats.shadowTokensSavedEst > 0)
  assert.equal(stats.optimized, 0)
  assert.equal(stats.deduped, 0)
  let spillExists = true
  try { await fs.access(cfg.spillDir) } catch { spillExists = false }
  assert.equal(spillExists, false)
})

function fakeCtxForBatch(onExecute) {
  const registered = []
  const ctx = {
    on() {}, get() { return undefined }, logger: { info() {}, warn() {} },
    tools: { register(def) { registered.push(def) }, execute: onExecute }
  }
  return { ctx, registered }
}

test('batch_tools rejects empty, oversized and blocked calls without executing', async () => {
  let executed = 0
  const { ctx } = fakeCtxForBatch(async () => { executed++; return { results: [], additionalContexts: [], concluded: false } })
  const def = createBatchToolDefinition({ batchMaxCalls: 3, batchBlockedTools: ['read_image'], batchAllowedTools: [] }, ctx)
  assert.equal(def.name, 'batch_tools')
  const exec = { callId: 'c1', signal: new AbortController().signal }
  assert.ok((await def.execute({ calls: [] }, exec)).includes('rejected'))
  assert.ok((await def.execute({ calls: [1, 2, 3, 4].map(() => ({ tool: 'read', arguments: {} })) }, exec)).includes('exceeds max 3'))
  const blockedOut = await def.execute({ calls: [{ tool: 'read_image', arguments: {} }, { tool: 'batch_tools', arguments: {} }] }, exec)
  assert.ok(blockedOut.includes('rejected') && blockedOut.includes('read_image') && blockedOut.includes('batch_tools'))
  assert.equal(executed, 0)
})

test('batch_tools executes valid calls, forwards context and formats results', async () => {
  const requests = []
  const { ctx } = fakeCtxForBatch(async req => {
    requests.push(req)
    return {
      results: req.calls.map((c, i) => ({
        callId: c.id,
        result: i === 1
          ? { isError: true, error: { message: 'boom' }, content: [{ type: 'text', text: 'inner error text' }] }
          : { isError: false, content: [{ type: 'text', text: 'out for ' + c.name }] }
      })),
      additionalContexts: [{ role: 'user', content: [{ type: 'text', text: 'ctx' }] }],
      concluded: true
    }
  })
  const def = createBatchToolDefinition({ batchMaxCalls: 8, batchBlockedTools: ['read_image'], batchAllowedTools: ['ops_bash', 'read'] }, ctx)
  const deferred = []
  let concluded = false
  const exec = {
    callId: 'call_x', signal: new AbortController().signal, agent: { id: 'a' }, toolStep: { token: 1 },
    deferContext(m) { deferred.push(m) }, concludeTurn() { concluded = true }
  }
  const out = await def.execute({
    calls: [
      { tool: 'ops_bash', arguments: { cmd: 'ls' } },
      { tool: 'read', arguments: { file_path: 'x' } }
    ]
  }, exec)
  assert.equal(requests.length, 1)
  const req = requests[0]
  assert.equal(req.calls.length, 2)
  assert.deepEqual(req.calls[0], { type: 'tool-call', id: 'batch_call_x_1', name: 'ops_bash', arguments: '{"cmd":"ls"}' })
  assert.equal(req.agent, exec.agent)
  assert.equal(req.toolStep, exec.toolStep)
  assert.equal(req.log, undefined)
  assert.equal(deferred.length, 1)
  assert.equal(concluded, true)
  assert.ok(out.includes('2/2 call(s) finished'))
  assert.ok(out.includes('## [1] ops_bash -> OK'))
  assert.ok(out.includes('## [2] read -> ERROR'))
  assert.ok(out.includes('out for ops_bash') && out.includes('inner error text'))
})

test('apply registers batch_tools only when batchTool is enabled and tools.register exists', () => {
  const { ctx, registered } = fakeCtxForBatch(async () => ({ results: [], additionalContexts: [], concluded: false }))
  apply(ctx, { ...BASE_CFG, batchTool: true, spillDir: path.join(os.tmpdir(), 'toolopt-unused-spill') })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, 'batch_tools')
  const { ctx: ctx2, registered: reg2 } = fakeCtxForBatch(async () => ({ results: [], additionalContexts: [], concluded: false }))
  apply(ctx2, { ...BASE_CFG, batchTool: false })
  assert.equal(reg2.length, 0)
})
