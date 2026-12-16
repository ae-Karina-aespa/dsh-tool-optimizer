import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'
import { normalizeConfig, configForTool } from '../lib/config.js'
import { createBatchToolDefinition } from '../lib/batch-tool.js'

const CFG = {
  enabled: true, allowAllTools: true, batchTool: false, expandTool: false, dedupe: true, dedupeTtlMs: 600000,
  minChars: 300, errorMinChars: 400, budgetChars: 3000, headLines: 30, tailLines: 15,
  maxErrorLines: 10, maxLineChars: 200, minSavingChars: 200, keepRatioMax: 0.75,
  maxSpillBytes: 4000000, denoise: true, jsonCompact: true, jsonTable: true,
  skipTools: ['read', 'write', 'edit', 'apply_patch', 'read_image']
}

function bigLog(lines, errAt) {
  const out = []
  for (let i = 0; i < lines; i++) {
    if (i === errAt) out.push(`2026-12-16 02:00:00 ERROR failed to connect: timeout at step ${i}`)
    else out.push(`2026-12-16 02:00:00 INFO step ${i} ok payload=${'x'.repeat(50)}`)
  }
  return out.join('\n')
}

async function setup(extra = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolopt-v2-'))
  const cfg = { ...CFG, spillDir: path.join(dir, 'spill'), statsFile: path.join(dir, 'stats.json'), callLogFile: path.join(dir, 'calls.jsonl'), ...extra }
  const listeners = {}
  const ctx = {
    on(event, fn) { listeners[event] = fn },
    get() { return undefined },
    logger: { info() {}, warn() {} },
    effect() {}
  }
  apply(ctx, cfg)
  return { handler: listeners['tools/post-execute'], cfg, dir }
}

async function call(handler, name, text, opts = {}) {
  const exec = { name, arguments: opts.args || { cmd: 'echo hi' }, callId: 'c1', agent: { session: { header: { id: 'sess-1' } } } }
  const result = { content: [{ type: 'text', text }], isError: false }
  return handler(exec, result, async () => ({ kind: 'accept' }))
}

test('config presets and per-tool overrides normalize correctly', () => {
  const conservative = normalizeConfig({ profile: 'conservative' })
  assert.equal(conservative.budgetChars, 12000)
  assert.equal(conservative.keepRatioMax, 0.75)
  const custom = normalizeConfig({ profile: 'aggressive', budgetChars: 6000, minChars: 10 })
  assert.equal(custom.budgetChars, 6000)
  assert.equal(custom.keepRatioMax, 0.85)
  const withOverride = normalizeConfig({ toolOverrides: { web_fetch: { budgetChars: 4000, unknownKey: 1 }, bad: 'x' } })
  assert.equal(withOverride.budgetChars, 8000)
  assert.equal(configForTool(withOverride, 'web_fetch').budgetChars, 4000)
  assert.equal(configForTool(withOverride, 'ops_bash').budgetChars, 8000)
  assert.equal(withOverride.toolOverrides.web_fetch.unknownKey, undefined)
  assert.equal(withOverride.toolOverrides.bad, undefined)
})

test('per-tool override can disable optimization for one tool only', async () => {
  const { handler } = await setup({ toolOverrides: { ops_bash: { enabled: false } } })
  const log = bigLog(600, 333)
  assert.equal((await call(handler, 'ops_bash', log)).content, undefined)
  const other = await call(handler, 'other_tool', log)
  assert.ok(other.content && other.content[0].text.startsWith('[tool-optimizer #'))
})

test('per-tool override applies its own budgetChars', async () => {
  const { handler } = await setup({ toolOverrides: { web_fetch: { budgetChars: 600, headLines: 5, tailLines: 3 } } })
  const decision = await call(handler, 'web_fetch', bigLog(400, 200))
  assert.ok(decision.content && decision.content[0].text.length < 1400)
})

test('per-call JSONL audit log records optimized actions', async () => {
  const { handler, cfg } = await setup({ callLog: true })
  const d = await call(handler, 'ops_bash', bigLog(600, 333))
  assert.ok(d.content)
  await new Promise(r => setTimeout(r, 1100))
  const lines = (await fs.readFile(cfg.callLogFile, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.ok(lines.length >= 1)
  assert.equal(lines[0].tool, 'ops_bash')
  assert.equal(lines[0].action, 'optimized')
  assert.ok(lines[0].tokensSaved > 0)
})

test('batch tool description carries optional workflow guidance', () => {
  const ctx = { tools: { execute: async () => ({ results: [], additionalContexts: [], concluded: false }) } }
  const withGuide = createBatchToolDefinition(normalizeConfig({ batchWorkflowGuidance: true }), ctx)
  const noGuide = createBatchToolDefinition(normalizeConfig({ batchWorkflowGuidance: false }), ctx)
  assert.ok(withGuide.description.includes('checklist'))
  assert.ok(!noGuide.description.includes('checklist'))
})
