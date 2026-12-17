import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'
import { normalizeConfig } from '../lib/config.js'
import { createBatchToolDefinition } from '../lib/batch-tool.js'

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

function failOnceThenOk(name) {
  let attempts = 0
  return batchCtx(async (req) => ({
    results: req.calls.map(c => {
      if (c.name === name) {
        attempts++
        if (attempts === 1) return { callId: c.id, result: { isError: true, content: [{ type: 'text', text: 'first failure' }] } }
        return { callId: c.id, result: { content: [{ type: 'text', text: 'recovered' }] } }
      }
      return { callId: c.id, result: { content: [{ type: 'text', text: 'ok' }] } }
    }),
    additionalContexts: [],
    concluded: false
  }))
}

test('normalizeConfig exposes an explicit batchRetryTools list', () => {
  const defaults = normalizeConfig({})
  assert.ok(Array.isArray(defaults.batchRetryTools))
  assert.ok(defaults.batchRetryTools.includes('glob'))
  assert.ok(defaults.batchRetryTools.includes('pwsh') === false)
  const custom = normalizeConfig({ batchRetryTools: ['custom_read'], batchAllowedTools: ['custom_read'] })
  assert.deepEqual(custom.batchRetryTools, ['custom_read'])
  const explicitEmpty = normalizeConfig({ batchRetryTools: [] })
  assert.deepEqual(explicitEmpty.batchRetryTools, [])
})

test('a custom read-only tool granted retry permission is retried after failure', async () => {
  const { ctx, requests, tracks } = failOnceThenOk('custom_read')
  const cfg = normalizeConfig({
    batchAllowedTools: ['custom_read'],
    batchRetryTools: ['custom_read'],
    batchMaxRetries: 1
  })
  const def = createBatchToolDefinition(cfg, ctx, (f, d) => tracks.push([f, d]))
  const out = await def.execute({ calls: [{ tool: 'custom_read', arguments: { path: 'x' } }] }, { callId: 'c-retry-ok' })
  assert.equal(requests.length, 2)
  assert.ok(tracks.some(([f, d]) => f === 'batchRetryCalls' && d === 1))
  assert.match(out, /custom_read -> OK/)
  assert.ok(!tracks.some(([f]) => f === 'batchRetryPolicyDenied'))
})

test('batch access alone does not grant retry; policy denial is counted', async () => {
  const { ctx, requests, tracks } = failOnceThenOk('custom_read')
  const cfg = normalizeConfig({
    batchAllowedTools: ['custom_read'],
    batchRetryTools: [],
    batchMaxRetries: 1
  })
  const def = createBatchToolDefinition(cfg, ctx, (f, d) => tracks.push([f, d]))
  await def.execute({ calls: [{ tool: 'custom_read', arguments: { path: 'x' } }] }, { callId: 'c-retry-denied' })
  assert.equal(requests.length, 1)
  assert.ok(tracks.some(([f, d]) => f === 'batchRetryPolicyDenied' && d === 1))
  assert.ok(!tracks.some(([f]) => f === 'batchRetryCalls'))
})

async function makePlugin(raw = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolopt-v7-'))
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
  const core = apply(ctx, {
    batchTool: false,
    ...raw,
    spillDir: path.join(dir, 'spill'),
    statsFile: path.join(dir, 'stats.json'),
    callLogFile: path.join(dir, 'calls.jsonl'),
    batchLogFile: path.join(dir, 'batch-calls.jsonl')
  })
  return { dir, core, handler: listeners['tools/post-execute'] }
}

async function post(handler, name, text) {
  return handler(
    { name, arguments: {}, callId: 'c1', agent: { session: { header: { id: 'sess-v7' } } } },
    { content: [{ type: 'text', text }] },
    async () => ({ kind: 'accept' })
  )
}

test('skip reasons are attributed per tool in stats.skipByTool', async () => {
  const { core, handler } = await makePlugin()
  await post(handler, 'ops_bash', 'short output')
  assert.equal(core.telemetry.stats.skippedNotAllowed, 1)
  assert.equal(core.telemetry.stats.skipByTool.ops_bash.skippedNotAllowed, 1)

  const { core: core2, handler: handler2 } = await makePlugin({ allowAllTools: true })
  await post(handler2, 'ops_bash', 'short output')
  assert.equal(core2.telemetry.stats.belowMinChars, 1)
  assert.equal(core2.telemetry.stats.skipByTool.ops_bash.belowMinChars, 1)
  assert.equal(core2.telemetry.stats.skipByTool.ops_bash.skippedNotAllowed, undefined)
})

test('freshStats preserves skipByTool from an older stats file', async () => {
  const { freshStats } = await import('../lib/telemetry.js')
  const restored = freshStats({ version: 3, skipByTool: { ops_bash: { skippedNotAllowed: 7 } } })
  assert.equal(restored.skipByTool.ops_bash.skippedNotAllowed, 7)
  assert.equal(restored.batchRetryPolicyDenied, 0)
})

test('DSH rc.4 compatibility: ops_bash arguments without description are forwarded unchanged', async () => {
  const { ctx, requests } = batchCtx(async (req) => ({
    results: req.calls.map(c => ({ callId: c.id, result: { content: [{ type: 'text', text: 'ok' }] } })),
    additionalContexts: [],
    concluded: false
  }))
  const def = createBatchToolDefinition(
    normalizeConfig({ batchAllowedTools: ['ops_bash'] }), ctx
  )
  await def.execute({ calls: [{ tool: 'ops_bash', arguments: { cmd: 'echo rc4' } }] }, { callId: 'c-rc4' })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].calls[0].name, 'ops_bash')
  assert.equal(requests[0].calls[0].arguments, '{"cmd":"echo rc4"}')
  assert.ok(!JSON.parse(requests[0].calls[0].arguments).hasOwnProperty('description'))
})
