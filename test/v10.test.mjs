/**
 * v10 — 0.6.1 post-audit regression tests.
 *
 * BUG A: compression allowlist must honor allowAllTools / allowTools:['*']
 *        at the adapter layer, matching policy.isToolAllowed. But that must
 *        NOT widen schema-mismatch rejection, batch, or retry permissions.
 * BUG B: exec.definition is strongest evidence and must be honored even when
 *        ctx.tools.getAll() is unavailable; a schema-drifted definition must
 *        be REJECTED, never downgraded. With no exec.definition, the legacy
 *        registry-unavailable unknown downgrade still applies (allowlist-bound).
 *
 * No test here disables schema verification or widens permissions to pass.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../lib/index.js'
import { normalizeConfig } from '../lib/config.js'
import {
  createToolAdapter, REGISTRY_STATE, REGISTRY_REASON, TOOL_SCHEMA_STATUS
} from '../lib/tool-adapter.js'
import { createBatchToolDefinition } from '../lib/batch-tool.js'
import { HOST_TOOL_BASELINE } from '../lib/host-tool-baseline.js'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.join(TEST_DIR, 'fixtures', 'host-tool-schemas.json')
const rawEvidence = JSON.parse(fsSync.readFileSync(FIXTURE, 'utf8'))
const rawByName = new Map(rawEvidence.tools.map(t => [t.name, t]))
const allDefs = () => rawEvidence.tools.map(t => ({ name: t.name, description: t.description, parameters: JSON.parse(JSON.stringify(t.parameters)), execute: async () => ({}) }))
const defOf = (name) => { const s = rawByName.get(name); return { name: s.name, description: s.description, parameters: JSON.parse(JSON.stringify(s.parameters)), execute: async () => ({}) } }
const drift = (name) => { const d = defOf(name); d.parameters.properties.__v10_drift = { type: 'string' }; return d }

function pluginCtx(registry, listeners, registered) {
  return {
    on(event, fn) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(fn) },
    emit(event, ...args) { for (const fn of (listeners.get(event) || [])) fn(...args) },
    logger: { info() {}, warn() {} },
    effect() {},
    tools: {
      getAll() { return registry },
      register(def) { registered.push(def) },
      execute: async () => ({ results: [], additionalContexts: [], concluded: false })
    }
  }
}
async function makePlugin(raw = {}, registry = allDefs()) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolopt-v10-'))
  const listeners = new Map()
  const registered = []
  const ctx = pluginCtx(registry, listeners, registered)
  const core = apply(ctx, {
    batchTool: false,
    ...raw,
    spillDir: raw.spillDir || path.join(dir, 'spill'),
    statsFile: raw.statsFile || path.join(dir, 'stats.json'),
    callLogFile: raw.callLogFile || path.join(dir, 'calls.jsonl'),
    batchLogFile: raw.batchLogFile || path.join(dir, 'batch-calls.jsonl')
  })
  return { dir, core, ctx, handler: (listeners.get('tools/post-execute') || [])[0] }
}
function bigOutput(tool) {
  return Array.from({ length: 220 }, (_, i) => `${tool} line ${i} ${'y'.repeat(50)}`).join('\n')
}
async function call(handler, name, text, opts = {}) {
  const exec = {
    name, arguments: opts.args || { cmd: 'echo hi' }, callId: opts.callId || 'c10',
    agent: { session: { header: { id: 'sess-v10' } } }
  }
  if (opts.definition !== undefined) exec.definition = opts.definition
  const result = { content: [{ type: 'text', text }], isError: Boolean(opts.isError) }
  return handler(exec, result, async () => ({ kind: 'accept' }))
}

// ---------------------------------------------------------------------------
// BUG A — wildcard allowlist consistency (policy <-> adapter)
// ---------------------------------------------------------------------------
test('v10-A1 allowAllTools=true admits a scope-unknown tool at the adapter layer', () => {
  const cfg = normalizeConfig({ allowAllTools: true, allowTools: ['grep'] })
  const scoped = allDefs().filter(d => d.name !== 'pwsh') // pwsh not in scoped view
  const adapter = createToolAdapter({ tools: { getAll: () => scoped } }, cfg)
  const v = adapter.verify('pwsh')
  assert.equal(v.state, REGISTRY_STATE.UNKNOWN)
  assert.equal(v.reason, REGISTRY_REASON.SCOPE_VISIBILITY_UNKNOWN)
  assert.equal(v.skipReason, null)
  assert.equal(v.downgradeEligible, true)
})

test('v10-A2 allowTools:["*"] admits a scope-unknown tool at the adapter layer', () => {
  const cfg = normalizeConfig({ allowTools: ['*'] })
  const scoped = allDefs().filter(d => d.name !== 'pwsh')
  const adapter = createToolAdapter({ tools: { getAll: () => scoped } }, cfg)
  const v = adapter.verify('pwsh')
  assert.equal(v.state, REGISTRY_STATE.UNKNOWN)
  assert.equal(v.downgradeEligible, true)
  assert.equal(v.skipReason, null)
})

test('v10-A3 wildcard downgrade still REJECTS a schema-mismatched tool (no security widening)', () => {
  const cfg = normalizeConfig({ allowAllTools: true, allowUnverifiedTools: true })
  const registry = allDefs().map(d => d.name === 'grep' ? drift('grep') : d)
  const adapter = createToolAdapter({ tools: { getAll: () => registry } }, cfg)
  const v = adapter.verify('grep')
  assert.equal(v.state, REGISTRY_STATE.REJECTED)
  assert.equal(v.reason, REGISTRY_REASON.SCHEMA_MISMATCH)
  assert.equal(v.downgradeEligible, false)
  assert.ok(v.extraSkipReasons.includes('skippedSchemaMismatch'))
})

test('v10-A4 wildcard downgrade never grants batch or retry permission', () => {
  const cfg = normalizeConfig({ allowAllTools: true, batchAllowedTools: ['grep'], batchRetryTools: [] })
  const scoped = allDefs().filter(d => d.name !== 'pwsh')
  const adapter = createToolAdapter({ tools: { getAll: () => scoped } }, cfg)
  const v = adapter.verify('pwsh')
  assert.equal(v.downgradeEligible, true)
  // The verdict carries no batch/retry grant; batch admission is a separate gate.
  assert.equal(v.batchAllowed, undefined)
  assert.equal(v.retryGranted, undefined)
  const allowList = new Set(cfg.batchAllowedTools)
  assert.equal(allowList.has('pwsh'), false)
  assert.equal(cfg.batchRetryTools.includes('pwsh'), false)
  const ctx = { tools: { execute: async () => ({ results: [], additionalContexts: [], concluded: false }) } }
  assert.ok(createBatchToolDefinition(cfg, ctx, () => {}))
})

test('v10-A5 allowAllTools=true + missing tool still actually optimizes end-to-end', async () => {
  const scoped = allDefs().filter(d => d.name !== 'pwsh')
  const plugin = await makePlugin({ allowAllTools: true }, scoped)
  const out = await call(plugin.handler, 'pwsh', bigOutput('pwsh'), { definition: defOf('pwsh') })
  assert.ok(out && out.content && out.content[0].text.startsWith('[tool-optimizer #'))
  await plugin.core.telemetry.flush()
  assert.ok(plugin.core.telemetry.stats.optimized >= 1)
})

// ---------------------------------------------------------------------------
// BUG B — exec.definition honored when registry unavailable
// ---------------------------------------------------------------------------
test('v10-B1 registry unavailable + consistent exec.definition -> verified', () => {
  const cfg = normalizeConfig({ allowTools: ['pwsh'] })
  const adapter = createToolAdapter({ tools: { getAll: () => undefined } }, cfg)
  const v = adapter.verify('pwsh', { definition: defOf('pwsh') })
  assert.equal(v.state, REGISTRY_STATE.VERIFIED)
  assert.equal(v.reason, REGISTRY_REASON.SCHEMA_MATCH)
  assert.equal(v.definitionSource, 'exec.definition')
  assert.equal(v.skipReason, null)
  assert.equal(Boolean(HOST_TOOL_BASELINE.pwsh), true)
})

test('v10-B2 registry unavailable + schema-drifted exec.definition -> rejected, never downgraded', () => {
  const cfg = normalizeConfig({ allowAllTools: true, allowUnverifiedTools: true })
  const adapter = createToolAdapter({ tools: { getAll: () => undefined } }, cfg)
  const v = adapter.verify('pwsh', { definition: drift('pwsh') })
  assert.equal(v.state, REGISTRY_STATE.REJECTED)
  assert.equal(v.reason, REGISTRY_REASON.SCHEMA_MISMATCH)
  assert.equal(v.skipReason, 'skippedSchemaChanged')
  assert.equal(v.downgradeEligible, false)
  assert.equal(v.definitionSource, 'exec.definition')
})

test('v10-B3 registry unavailable + no exec.definition -> legacy unknown downgrade (allowlist-bound)', () => {
  const cfg = normalizeConfig({ allowTools: ['pwsh'] })
  const adapter = createToolAdapter({ tools: { getAll: () => undefined } }, cfg)
  const v = adapter.verify('pwsh')
  assert.equal(v.state, REGISTRY_STATE.UNKNOWN)
  assert.equal(v.reason, REGISTRY_REASON.REGISTRY_UNAVAILABLE)
  assert.equal(v.status, TOOL_SCHEMA_STATUS.REGISTRY_UNAVAILABLE)
  assert.equal(v.downgradeEligible, true)
  assert.equal(v.definitionSource, 'none')
  // Not-allowlisted tool must NOT be downgraded even with unavailable registry.
  assert.equal(adapter.verify('glob').downgradeEligible, false)
})

test('v10-B4 statusOf reflects exec.definition verdict when getAll unavailable', () => {
  const cfg = normalizeConfig({ allowTools: ['pwsh'] })
  const adapter = createToolAdapter({ tools: { getAll: () => undefined } }, cfg)
  const st = adapter.statusOf('pwsh', { definition: defOf('pwsh') })
  assert.equal(st.status, TOOL_SCHEMA_STATUS.VERIFIED)
  assert.equal(st.verified, true)
  const stDrift = adapter.statusOf('pwsh', { definition: drift('pwsh') })
  assert.equal(stDrift.status, TOOL_SCHEMA_STATUS.SCHEMA_CHANGED)
  assert.equal(stDrift.verified, false)
})

test('v10-B5 registry unavailable + drifted exec.definition is rejected end-to-end (original output survives)', async () => {
  const ctxNoGetAll = {
    on(event, fn) { if (!this._l) this._l = {}; this._l[event] = fn },
    logger: { info() {}, warn() {} },
    effect() {},
    tools: {
      register() {},
      execute: async () => ({ results: [], additionalContexts: [], concluded: false })
      // no getAll -> registry unavailable
    }
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolopt-v10b-'))
  const core = apply(ctxNoGetAll, {
    allowTools: ['pwsh'], batchTool: false,
    spillDir: path.join(dir, 'spill'), statsFile: path.join(dir, 'stats.json'),
    callLogFile: path.join(dir, 'calls.jsonl'), batchLogFile: path.join(dir, 'batch-calls.jsonl')
  })
  const handler = ctxNoGetAll._l['tools/post-execute']
  const text = bigOutput('pwsh')
  const out = await call(handler, 'pwsh', text, { definition: drift('pwsh') })
  // Original decision untouched: no replacement content injected.
  assert.equal(out.content, undefined)
  await core.telemetry.flush()
  assert.ok((core.telemetry.stats.skippedSchemaChanged || 0) >= 1)
  assert.equal(core.telemetry.stats.optimized || 0, 0)
})

// ---------------------------------------------------------------------------
// Counting hygiene: state counters remain mutually exclusive under both fixes
// ---------------------------------------------------------------------------
test('v10-C1 three-state counters stay mutually exclusive across mixed verdicts', async () => {
  const scoped = allDefs().filter(d => d.name !== 'pwsh')
  const plugin = await makePlugin({ allowTools: ['pwsh', 'ops_bash', 'grep'] }, scoped)
  // ops_bash: confirmed absent (legacy name) -> rejected
  await call(plugin.handler, 'ops_bash', bigOutput('ops_bash'))
  // pwsh: scope-unknown + exec.definition consistent -> verified
  await call(plugin.handler, 'pwsh', bigOutput('pwsh'), { definition: defOf('pwsh') })
  // grep: present in view but schema-drifted -> rejected
  await call(plugin.handler, 'grep', bigOutput('grep'), { definition: drift('grep') })
  await plugin.core.telemetry.flush()
  const s = plugin.core.telemetry.stats
  const total = (s.registryVerified || 0) + (s.registryRejected || 0) + (s.registryUnknown || 0)
  assert.equal(total, 3)
  assert.equal(s.registryVerified, 1)
  assert.equal(s.registryRejected, 2)
  assert.equal(s.registryUnknown, 0)
})
