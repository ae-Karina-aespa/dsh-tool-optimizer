import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'
import { normalizeConfig } from '../lib/config.js'

const sleep = ms => new Promise(r => setTimeout(r, ms))

function mediumOutput(lines = 90) {
  const out = []
  for (let i = 0; i < lines; i++) {
    if (i === 40) out.push('Saved: F:/deepseek/persona/home/render/home_living.png  # FATAL preview marker')
    else out.push('step ' + String(i).padStart(3, '0') + ': generated mesh chunk ' + (i * 7919 % 100000) + ' payload=' + 'ab'.repeat(8))
  }
  return out.join('\n')
}

async function setup(raw = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolopt-work-'))
  const cfg = {
    allowAllTools: true,
    expandTool: false,
    ...raw,
    spillDir: path.join(dir, 'spill'),
    statsFile: path.join(dir, 'stats.json'),
    callLogFile: path.join(dir, 'calls.jsonl')
  }
  const listeners = {}
  const registered = []
  const ctx = {
    on(event, fn) { listeners[event] = fn },
    get() { return undefined },
    logger: { info() {}, warn() {} },
    effect() {},
    tools: { register(def) { registered.push(def) }, execute: async () => ({ results: [], additionalContexts: [], concluded: false }) }
  }
  apply(ctx, cfg)
  return { ctx, cfg, listeners, registered, handler: listeners['tools/post-execute'], dir }
}

async function call(handler, name, content, opts = {}) {
  const exec = {
    name,
    arguments: opts.args || { file_path: 'x' },
    callId: opts.callId || 'call_1',
    agent: { session: { header: { id: 'sess-work' } } }
  }
  const result = { isError: Boolean(opts.isError), content: Array.isArray(content) ? content : [{ type: 'text', text: content }] }
  return handler(exec, result, async () => opts.decision || ({ kind: 'accept' }))
}

test('load writes stats provenance even before any tool call', async () => {
  const { cfg } = await setup()
  await sleep(950)
  const stats = JSON.parse(await fs.readFile(cfg.statsFile, 'utf8'))
  assert.equal(stats.loads, 1)
  assert.ok(stats.lastLoadAt > 0)
  assert.equal(stats.hookCalls, 0)
})

test('balanced profile now compresses medium 1.5k-8k output (old dead zone) and spills exact original', async () => {
  const { handler, cfg } = await setup()
  const text = mediumOutput(90)
  assert.ok(text.length > 1500 && text.length < 8000, 'fixture length ' + text.length)
  const before = { bytes: Buffer.byteLength(text, 'utf8') }
  // Confirm the old adaptive-window dead zone would not have triggered denoise alone.
  const decision = await call(handler, 'ops_bash', text)
  assert.ok(decision.content && decision.content[0].text.startsWith('[tool-optimizer #'), 'should optimize medium output')
  const out = decision.content[0].text
  assert.ok(out.length < text.length * 0.8, `saved enough: ${out.length}/${text.length}`)
  assert.ok(out.includes('FATAL preview marker'))
  assert.ok(out.includes('完整原文：'))
  const locator = out.split('完整原文：')[1].split('（')[0].split('\n')[0]
  assert.equal(await fs.readFile(locator, 'utf8'), text)
  await sleep(950)
  const stats = JSON.parse(await fs.readFile(cfg.statsFile, 'utf8'))
  assert.equal(stats.hookCalls, 1)
  assert.equal(stats.seen, 1)
  assert.equal(stats.optimized, 1)
  assert.equal(stats.byTool.ops_bash.optimized, 1)
  assert.ok(stats.bytesAfter < before.bytes)
  assert.ok(stats.tokensSavedEst > 0)
  assert.ok(stats.lastActionAt > 0)
})

test('no-op hook calls are still counted and persisted with skip reasons', async () => {
  const { handler, cfg } = await setup()
  await call(handler, 'ops_bash', 'tiny output')
  await call(handler, 'read', 'x'.repeat(4000))
  await call(handler, 'ops_bash', [{ type: 'image', data: 'abc' }])
  await call(handler, 'ops_bash', mediumOutput(90), { decision: { kind: 'accept', value: { raw: true } } })
  await sleep(950)
  const stats = JSON.parse(await fs.readFile(cfg.statsFile, 'utf8'))
  assert.equal(stats.hookCalls, 4)
  assert.equal(stats.belowMinChars, 1)
  assert.equal(stats.skippedTool, 1)
  assert.equal(stats.skippedNonText, 1)
  assert.equal(stats.skippedDecision, 1)
  assert.equal(stats.optimized, 0)
  assert.ok(stats.lastHookAt > 0)
})

test('non-shadow registers batch_tools; shadow mode does not', async () => {
  const normal = await setup()
  assert.deepEqual(normal.registered.map(d => d.name), ['batch_tools'])
  const shadow = await setup({ shadowMode: true })
  assert.equal(shadow.registered.length, 0)
  const shadowDecision = await call(shadow.handler, 'ops_bash', mediumOutput(90))
  assert.equal(shadowDecision.content, undefined)
  await sleep(950)
  const stats = JSON.parse(await fs.readFile(shadow.cfg.statsFile, 'utf8'))
  assert.equal(stats.hookCalls, 1)
  assert.equal(stats.shadowOptimized, 1)
  assert.equal(stats.optimized, 0)
})

test('simulated host flow over 10 mixed results proves enablement end-to-end', async () => {
  const { handler, cfg, registered } = await setup()
  const medium = mediumOutput(90)
  const total = 10
  for (let i = 0; i < total; i++) {
    if (i < 3) await call(handler, 'ops_bash', medium, { callId: 'c' + i, args: { cmd: 'run-' + i } })
    else if (i < 6) await call(handler, 'ops_bash', 'short ' + i, { callId: 'c' + i })
    else if (i < 9) await call(handler, 'read_image', [{ type: 'image', data: 'x' }], { callId: 'c' + i })
    else await call(handler, 'ops_bash', [{ type: 'image', data: 'x' }], { callId: 'c' + i })
  }
  assert.equal(registered.length, 1)
  await sleep(950)
  const stats = JSON.parse(await fs.readFile(cfg.statsFile, 'utf8'))
  assert.equal(stats.loads, 1)
  assert.equal(stats.hookCalls, total)
  assert.equal(stats.seen, 3)
  assert.equal(stats.optimized, 3)
  assert.equal(stats.belowMinChars, 3)
  assert.equal(stats.skippedTool, 3)
  assert.equal(stats.skippedNonText, 1)
  assert.ok(stats.tokensSavedEst > 1000)
  const logLines = (await fs.readFile(cfg.callLogFile, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(logLines.filter(x => x.action === 'optimized').length, 3)
  assert.equal(normalizeConfig({ profile: 'balanced', enabled: true }).enabled, true)
})
