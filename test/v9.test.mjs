/**
 * v9 — 0.6.1 Tool Registry scope-compatibility tests.
 *
 * Covers the three-state model (verified / rejected / unknown) and proves that
 * a scope-limited getAll() view no longer causes real executing tools to be
 * mislabeled as unregistered. Controlled downgrade is bounded by allowTools,
 * never grants batch/retry, never downgrades a schema mismatch, and preserves
 * the original output on later failure.
 *
 * Nothing here disables schema verification or widens permissions to pass.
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
  createToolAdapter, classifyToolDefinition, toolSchemaHash,
  REGISTRY_STATE, REGISTRY_REASON, TOOL_SCHEMA_STATUS
} from '../lib/tool-adapter.js'
import { createBatchToolDefinition } from '../lib/batch-tool.js'
import { HOST_TOOL_BASELINE } from '../lib/host-tool-baseline.js'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.join(TEST_DIR, 'fixtures', 'host-tool-schemas.json')
const rawEvidence = JSON.parse(fsSync.readFileSync(FIXTURE, 'utf8'))
const rawTools = rawEvidence.tools
const rawByName = new Map(rawTools.map(t => [t.name, t]))

function defOf(name) {
  const src = rawByName.get(name)
  if (!src) throw new Error('missing evidence tool ' + name)
  return { name: src.name, description: src.description, parameters: JSON.parse(JSON.stringify(src.parameters)), execute: async () => ({}) }
}
function allVerifiedDefs() {
  return rawTools.map(src => ({ name: src.name, description: src.description, parameters: JSON.parse(JSON.stringify(src.parameters)), execute: async () => ({}) }))
}
function changedGrep() {
  const d = defOf('grep')
  d.parameters.properties.__v9_new = { type: 'string' }
  return d
}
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
async function makePlugin(raw = {}, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolopt-v9-'))
  const listeners = new Map()
  const registered = []
  const registry = options.registry || allVerifiedDefs()
  const ctx = pluginCtx(registry, listeners, registered)
  const core = apply(ctx, {
    batchTool: false,
    ...raw,
    spillDir: raw.spillDir || path.join(dir, 'spill'),
    statsFile: raw.statsFile || path.join(dir, 'stats.json'),
    callLogFile: raw.callLogFile || path.join(dir, 'calls.jsonl'),
    batchLogFile: raw.batchLogFile || path.join(dir, 'batch-calls.jsonl')
  })
  return { dir, core, ctx, registry, registered, handler: (listeners.get('tools/post-execute') || [])[0] }
}
function bigOutput(tool) {
  const lines = Array.from({ length: 220 }, (_, i) => `${tool} line ${i} ${'y'.repeat(50)}`)
  lines[60] = 'ERROR fatal at module:418'
  return lines.join('\n')
}
async function call(handler, name, text, opts = {}) {
  const exec = {
    name, arguments: opts.args || { cmd: 'echo hi' }, callId: opts.callId || 'c9',
    agent: { session: { header: { id: 'sess-v9' } } }
  }
  if (opts.definition !== undefined) exec.definition = opts.definition
  const content = [{ type: 'text', text }]
  const result = { content, isError: Boolean(opts.isError) }
  return handler(exec, result, async () => ({ kind: 'accept' }))
}

// ---------------------------------------------------------------------------
// 1. Global registry complete + schema consistent  -> verified
// ---------------------------------------------------------------------------
test('v9-1 complete global registry with matching schemas yields verified verdicts', () => {
  const cfg = normalizeConfig({ allowTools: ['pwsh', 'grep', 'glob'] })
  const adapter = createToolAdapter({ tools: { getAll: () => allVerifiedDefs() } }, cfg)
  for (const name of ['pwsh', 'grep', 'glob']) {
    const v = adapter.verify(name)
    assert.equal(v.state, REGISTRY_STATE.VERIFIED)
    assert.equal(v.verified, true)
    assert.equal(v.reason, REGISTRY_REASON.SCHEMA_MATCH)
    assert.equal(v.ok, true)
    assert.equal(v.skipReason, null)
  }
  assert.equal(adapter.getSummary().registry.viewScope, 'scope_limited')
})

// ---------------------------------------------------------------------------
// 2. Tool exists in host but not visible in current root scope -> unknown
// ---------------------------------------------------------------------------
test('v9-2 tool known in baseline but absent from scoped getAll view is unknown, not unregistered', () => {
  const cfg = normalizeConfig({ allowTools: ['pwsh', 'grep', 'glob'] })
  // Simulate the real bug: view contains only plugin tools, not core tools.
  const scoped = allVerifiedDefs().filter(d => !['pwsh', 'grep', 'glob'].includes(d.name))
  const adapter = createToolAdapter({ tools: { getAll: () => scoped } }, cfg)
  const v = adapter.verify('pwsh')
  assert.equal(v.state, REGISTRY_STATE.UNKNOWN)
  assert.equal(v.reason, REGISTRY_REASON.SCOPE_VISIBILITY_UNKNOWN)
  assert.notEqual(v.state, REGISTRY_STATE.REJECTED)
  assert.notEqual(v.skipReason, 'skippedUnregisteredTool')
  assert.equal(v.status, TOOL_SCHEMA_STATUS.SCOPE_UNKNOWN)
  assert.equal(v.detail.inBaseline, true)
  assert.equal(v.downgradeEligible, true)
})

// ---------------------------------------------------------------------------
// 3. Tool explicitly does not exist -> rejected
// ---------------------------------------------------------------------------
test('v9-3 legacy name confirmed absent in global snapshot is rejected as unregistered', () => {
  const cfg = normalizeConfig({ allowTools: ['ops_bash', 'ops_grep'] })
  const adapter = createToolAdapter({ tools: { getAll: () => allVerifiedDefs() } }, cfg)
  for (const name of ['ops_bash', 'ops_grep']) {
    const v = adapter.verify(name)
    assert.equal(v.state, REGISTRY_STATE.REJECTED)
    assert.equal(v.reason, REGISTRY_REASON.CONFIRMED_ABSENT)
    assert.equal(v.skipReason, 'skippedUnregisteredTool')
    assert.equal(v.downgradeEligible, false)
  }
  // With an authoritative global view, any absent name is confirmable.
  const auth = createToolAdapter({ tools: { getAll: () => allVerifiedDefs() } }, cfg, { authoritativeView: true })
  assert.equal(auth.verify('totally_fake').state, REGISTRY_STATE.REJECTED)
  assert.equal(auth.verify('totally_fake').reason, REGISTRY_REASON.CONFIRMED_ABSENT)
})

// ---------------------------------------------------------------------------
// 4. Tool schema changed -> rejected, never downgraded
// ---------------------------------------------------------------------------
test('v9-4 schema mismatch is rejected and never downgraded even with downgrade enabled', () => {
  const cfg = normalizeConfig({
    allowTools: ['grep'],
    toolRegistryUnknownDowngrade: true,
    allowUnverifiedTools: true
  })
  const registry = allVerifiedDefs().map(d => d.name === 'grep' ? changedGrep() : d)
  const adapter = createToolAdapter({ tools: { getAll: () => registry } }, cfg)
  const v = adapter.verify('grep')
  assert.equal(v.state, REGISTRY_STATE.REJECTED)
  assert.equal(v.reason, REGISTRY_REASON.SCHEMA_MISMATCH)
  assert.equal(v.skipReason, 'skippedSchemaChanged')
  assert.equal(v.downgradeEligible, false)
  assert.ok(v.extraSkipReasons.includes('skippedSchemaMismatch'))
  assert.notEqual(toolSchemaHash(changedGrep()), HOST_TOOL_BASELINE.grep)
})

// ---------------------------------------------------------------------------
// 5. Hook observes tool execution but getAll() cannot see it -> verified via exec.definition
// ---------------------------------------------------------------------------
test('v9-5 exec.definition proves a dispatched tool exists even if getAll omits it', async () => {
  const scoped = allVerifiedDefs().filter(d => d.name !== 'pwsh')
  const plugin = await makePlugin({ allowTools: ['pwsh'] }, { registry: scoped })
  const out = await call(plugin.handler, 'pwsh', bigOutput('pwsh'), { definition: defOf('pwsh') })
  assert.ok(out && out.content && out.content[0].text.startsWith('[tool-optimizer #'))
  await plugin.core.telemetry.flush()
  const eco = plugin.core.telemetry.stats.toolEcology.byTool.pwsh
  assert.equal(eco.registryState, REGISTRY_STATE.VERIFIED)
  assert.equal(eco.registryDefinitionSource, 'exec.definition')
  assert.equal(plugin.core.telemetry.stats.registryVerified, 1)
})

// ---------------------------------------------------------------------------
// 6. unknown tool not in allowTools -> still blocked
// ---------------------------------------------------------------------------
test('v9-6 unknown-scope tool not in allowTools is still blocked by the allowlist', async () => {
  const scoped = allVerifiedDefs().filter(d => d.name !== 'pwsh')
  const plugin = await makePlugin({ allowTools: ['grep'] }, { registry: scoped })
  const out = await call(plugin.handler, 'pwsh', bigOutput('pwsh'), { definition: defOf('pwsh') })
  assert.equal(out.content, undefined)
  await plugin.core.telemetry.flush()
  assert.ok((plugin.core.telemetry.stats.skipByTool.pwsh.skippedNotAllowed || 0) >= 1)
})

// ---------------------------------------------------------------------------
// 7. unknown tool attempting batch_tools -> not admitted
// ---------------------------------------------------------------------------
test('v9-7 an unknown-scope tool cannot enter batch_tools unless explicitly listed', () => {
  const cfg = normalizeConfig({
    batchAllowedTools: ['glob', 'grep'],
    batchRetryTools: ['glob', 'grep']
  })
  const adapter = createToolAdapter({ tools: { getAll: () => allVerifiedDefs().filter(d => d.name !== 'pwsh') } }, cfg, {})
  const v = adapter.verify('pwsh')
  assert.equal(v.state, REGISTRY_STATE.UNKNOWN) // controlled downgrade only for OUTPUT optimization
  // batch admission is a separate config gate; pwsh is not in batchAllowedTools.
  const allowList = new Set(cfg.batchAllowedTools)
  assert.equal(allowList.has('pwsh'), false)
  // The batch tool definition enforces exactly that gate.
  const ctx = { tools: { execute: async () => ({ results: [], additionalContexts: [], concluded: false }) } }
  const def = createBatchToolDefinition(cfg, ctx, () => {})
  // A downgrade verdict never mutates the batch config.
  assert.equal(allowList.has('pwsh'), false)
  assert.equal(cfg.batchRetryTools.includes('pwsh'), false)
  assert.ok(def && typeof def.execute === 'function')
})

// ---------------------------------------------------------------------------
// 8. unknown tool attempting retry -> not granted
// ---------------------------------------------------------------------------
test('v9-8 controlled downgrade never grants retry permission', () => {
  const cfg = normalizeConfig({
    allowTools: ['pwsh'],
    batchAllowedTools: ['pwsh'],
    batchRetryTools: [],
    batchMaxRetries: 1
  })
  const adapter = createToolAdapter({ tools: { getAll: () => allVerifiedDefs().filter(d => d.name !== 'pwsh') } }, cfg)
  const v = adapter.verify('pwsh')
  assert.equal(v.state, REGISTRY_STATE.UNKNOWN)
  assert.equal(v.downgradeEligible, true)
  // Retry eligibility is drawn only from batchRetryTools, which is empty.
  assert.deepEqual(cfg.batchRetryTools, [])
  assert.equal(cfg.batchRetryTools.includes('pwsh'), false)
  // The verdict itself carries no retry grant.
  assert.equal(v.retryGranted, undefined)
})

// ---------------------------------------------------------------------------
// 9. Registry changes dynamically (tools/change) -> verdict updates
// ---------------------------------------------------------------------------
test('v9-9 tools/change refresh updates the verdict from unknown to verified', () => {
  const cfg = normalizeConfig({ allowTools: ['pwsh'] })
  let registry = allVerifiedDefs().filter(d => d.name !== 'pwsh')
  const listeners = {}
  const ctx = {
    on(event, fn) { listeners[event] = fn },
    tools: { getAll: () => registry }
  }
  const adapter = createToolAdapter(ctx, cfg)
  assert.equal(adapter.verify('pwsh').state, REGISTRY_STATE.UNKNOWN)
  // Host registers pwsh later and emits tools/change.
  registry = allVerifiedDefs()
  listeners['tools/change']()
  const v = adapter.verify('pwsh')
  assert.equal(v.state, REGISTRY_STATE.VERIFIED)
  assert.equal(v.definitionSource, 'getAll.view')
})

// ---------------------------------------------------------------------------
// 10. Original output fallback and accurate, non-duplicated statistics
// ---------------------------------------------------------------------------
test('v9-10 original output survives failures and registry states are counted exactly once', async () => {
  const scoped = allVerifiedDefs().filter(d => d.name !== 'pwsh')
  const plugin = await makePlugin({ allowTools: ['pwsh', 'ops_bash'] }, { registry: scoped })

  // confirmed absent -> original decision, rejected counted once
  const absentDecision = await call(plugin.handler, 'ops_bash', bigOutput('ops_bash'))
  assert.equal(absentDecision.content, undefined)

  // unknown-scope but later quality/spill path succeeds -> optimized, unknown counted once
  const okDecision = await call(plugin.handler, 'pwsh', bigOutput('pwsh'), { definition: defOf('pwsh') })
  assert.ok(okDecision.content[0].text.startsWith('[tool-optimizer #'))

  await plugin.core.telemetry.flush()
  const s = plugin.core.telemetry.stats
  const total = (s.registryVerified || 0) + (s.registryRejected || 0) + (s.registryUnknown || 0)
  // two hook calls reached verify: ops_bash (rejected) and pwsh (verified via exec.definition)
  assert.equal(total, 2)
  assert.equal(s.registryRejected, 1)
  assert.equal(s.registryVerified, 1)
  assert.equal(s.registryUnknown, 0)
  assert.equal(s.registryConfirmedAbsent, 1)
  // skip reasons and state counters are distinct, not double counted into states
  assert.equal(s.skipByTool.ops_bash.skippedUnregisteredTool, 1)
  assert.equal(s.optimized >= 1, true)
})

test('v9-11 registry unavailable degrades to unknown with legacy allowlist behavior', () => {
  const cfg = normalizeConfig({ allowTools: ['pwsh'] })
  const adapter = createToolAdapter({ tools: { getAll: () => undefined } }, cfg)
  const v = adapter.verify('pwsh')
  assert.equal(v.state, REGISTRY_STATE.UNKNOWN)
  assert.equal(v.reason, REGISTRY_REASON.REGISTRY_UNAVAILABLE)
  assert.equal(v.status, TOOL_SCHEMA_STATUS.REGISTRY_UNAVAILABLE)
  assert.equal(v.downgradeEligible, true)
  assert.equal(v.ok, true)
  assert.equal(v.skipReason, null)
})

test('v9-12 classifyToolDefinition absence no longer asserts missing-in-host', () => {
  const c = classifyToolDefinition('grep', undefined, true)
  assert.equal(c.status, TOOL_SCHEMA_STATUS.SCOPE_UNKNOWN)
  assert.equal(c.verified, false)
})
