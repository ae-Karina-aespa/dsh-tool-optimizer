import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'
import { normalizeConfig, DEFAULT_BATCH_ALLOWED_TOOLS } from '../lib/config.js'
import { createBatchToolDefinition, BATCH_TOOL_NAME } from '../lib/batch-tool.js'

const REAL_DSH_READONLY = [
  'ops_glob', 'ops_grep', 'ops_inspect_local_file', 'ops_status',
  'job_list', 'job_output', 'list_agents', 'web_fetch', 'web_search'
]

function makeCtx(executeImpl) {
  const registered = []
  const ctx = {
    on() {},
    get() { return undefined },
    logger: { info() {}, warn() {} },
    effect() {},
    tools: {
      register(def) { registered.push(def) },
      execute: executeImpl || (async () => ({ results: [], additionalContexts: [], concluded: false }))
    }
  }
  return { ctx, registered }
}

test('default batch allowlist uses real DSH tool names and excludes side-effecting tools', () => {
  assert.ok(DEFAULT_BATCH_ALLOWED_TOOLS.includes('ops_bash') === false)
  assert.ok(DEFAULT_BATCH_ALLOWED_TOOLS.includes('write') === false)
  assert.ok(DEFAULT_BATCH_ALLOWED_TOOLS.includes('edit') === false)
  for (const name of REAL_DSH_READONLY) {
    assert.ok(DEFAULT_BATCH_ALLOWED_TOOLS.includes(name), 'missing ' + name)
  }
  const cfg = normalizeConfig({})
  assert.ok(cfg.batchAllowedTools.includes('ops_glob'))
  assert.ok(cfg.batchAllowedTools.includes('ops_grep'))
})

test('batch_tools definition carries a TOOL_WORKFLOW system prompt guidance section', () => {
  const { ctx } = makeCtx()
  const def = createBatchToolDefinition(normalizeConfig({ batchAllowedTools: REAL_DSH_READONLY }), ctx)
  assert.equal(def.name, BATCH_TOOL_NAME)
  assert.ok(def.description.startsWith('PREFER THIS over separate calls'), def.description)
  assert.ok(def.guidance, 'guidance missing')
  assert.equal(def.guidance.section, 'tool:batch_tools')
  assert.equal(def.guidance.order, 'TOOL_WORKFLOW')
  assert.equal(typeof def.guidance.text, 'string')
  assert.match(def.guidance.text, /checklist/i)
  assert.match(def.guidance.text, /batch_tools/)
  assert.match(def.guidance.text, /verify/i)
  assert.ok(def.guidance.text.includes('ops_glob'))
})

test('batch guidance reflects opted-in ops_bash and batchWorkflowGuidance:false removes it', () => {
  const cfg = normalizeConfig({ batchAllowedTools: ['ops_bash', 'ops_glob'] })
  const { ctx } = makeCtx()
  const def = createBatchToolDefinition(cfg, ctx)
  assert.match(def.guidance.text, /ops_bash/)
  assert.match(def.description, /ops_bash/)

  const off = createBatchToolDefinition(normalizeConfig({ batchWorkflowGuidance: false, batchAllowedTools: ['ops_bash'] }), ctx)
  assert.equal(off.guidance, undefined)
  assert.doesNotMatch(off.description, /checklist/i)
})

test('apply() registers batch_tools with guidance and optimizer_expand', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolopt-v5-'))
  const { ctx, registered } = makeCtx()
  apply(ctx, {
    allowTools: ['web_fetch', 'web_search', 'ops_bash'],
    batchAllowedTools: ['ops_bash', 'ops_glob', 'ops_grep', 'web_fetch'],
    batchTool: true,
    spillDir: path.join(dir, 'spill'),
    statsFile: path.join(dir, 'stats.json'),
    callLogFile: path.join(dir, 'calls.jsonl'),
    batchLogFile: path.join(dir, 'batch-calls.jsonl'),
    expandTool: true
  })
  const names = registered.map(d => d.name)
  assert.ok(names.includes('batch_tools'))
  assert.ok(names.includes('optimizer_expand'))
  const batch = registered.find(d => d.name === 'batch_tools')
  assert.equal(batch.guidance.order, 'TOOL_WORKFLOW')
  assert.match(batch.guidance.text, /ops_bash/)
})

test('batch_tools executes opted-in ops_bash sub-calls and reports per-call status', async () => {
  const calls = []
  const { ctx } = makeCtx(async (req) => {
    calls.push(...req.calls)
    return {
      results: req.calls.map((c, i) => i === 1
        ? { result: { content: [{ type: 'text', text: 'boom' }], isError: true } }
        : { result: { content: [{ type: 'text', text: 'ok:' + c.name }], isError: false } }),
      additionalContexts: [],
      concluded: false
    }
  })
  const def = createBatchToolDefinition(
    normalizeConfig({ batchAllowedTools: ['ops_bash', 'ops_glob'] }), ctx)
  const out = await def.execute({ calls: [
    { tool: 'ops_bash', arguments: { cmd: 'ls' } },
    { tool: 'ops_glob', arguments: { pattern: '*.js' } }
  ] }, { callId: 'call1', agent: { session: { header: { id: 's' } } } })
  assert.equal(calls.length, 2)
  assert.ok(out.includes('[1] ops_bash -> OK'))
  assert.ok(out.includes('[2] ops_glob -> ERROR'))
})

test('batch_tools still rejects tools outside batchAllowedTools (default has no ops_bash)', async () => {
  let executed = 0
  const { ctx } = makeCtx(async () => { executed++; return { results: [] } })
  const def = createBatchToolDefinition(normalizeConfig({ batchAllowedTools: REAL_DSH_READONLY }), ctx)
  const out = await def.execute({ calls: [
    { tool: 'ops_glob', arguments: { pattern: '*.js' } },
    { tool: 'ops_bash', arguments: { cmd: 'rm -rf /' } }
  ] }, { callId: 'c2' })
  assert.equal(executed, 0)
  assert.match(out, /rejected \(nothing was executed\)/)
  assert.match(out, /ops_bash: not in batchAllowedTools/)
})
