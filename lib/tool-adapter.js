/**
 * Runtime host-tool adapter / registry verification (0.6.1).
 *
 * 0.6.1 — Tool Registry scope compatibility fix.
 * ------------------------------------------------
 * DSH's `ctx.tools.getAll()` is a SCOPE-DEPENDENT view: `getAll(scope?)` resolves
 * `selectRoot(scope).getAll(scope)` and, with no scope argument, returns only the
 * unscoped/root view. It is NOT a global enumeration of every host registration.
 * 0.6.0 wrongly treated "not in this view" as "not registered in the host", which
 * made real, executing tools (pwsh/grep/glob) look absent and hard-skipped them.
 *
 * The fix is a three-state verdict, never collapsing `unknown` into `unregistered`:
 *   - verified : a definition was observed AND its normalized parameter-schema
 *                SHA-256 equals the audited snapshot;
 *   - rejected : absence can be CONFIRMED (authoritative global view, or a name
 *                known absent from the global snapshot), or schema MISMATCH was
 *                observed on a real definition;
 *   - unknown  : the current view is insufficient to decide existence
 *                (scope-limited view, or registry unavailable).
 *
 * Evidence priority for existence (strongest first):
 *   1. exec.definition — the definition the host resolved and actually dispatched
 *      for THIS call (`contracts.ts:311-323`); if a tool reached post-execute it
 *      was resolved and dispatched, so this is direct proof of registration;
 *   2. ctx.tools.getAll() — positive presence is evidence; ABSENCE IS NOT, because
 *      the view is scope-limited;
 *   3. HOST_TOOL_BASELINE (58 tools, from cordis_inspect global listTools) — used
 *      only to compare schema hashes and to detect known-absent legacy names.
 *
 * Controlled downgrade for `unknown` (never a permission grant):
 *   - still requires the compression allowlist (allowTools / enabled override);
 *   - does NOT add anything to batchAllowedTools or batchRetryTools;
 *   - does NOT downgrade a schema MISMATCH (that is `rejected`);
 *   - original output is preserved on any later failure (optimizer behavior).
 *
 * This module never calls or registers a host tool and never changes host
 * execution permissions. It is read-only observation plus a verdict.
 */

import crypto from 'node:crypto'
import {
  HOST_TOOL_BASELINE,
  HOST_TOOL_BASELINE_COUNT,
  HOST_TOOL_BASELINE_OBSERVED_AT
} from './host-tool-baseline.js'

/** Legacy schema-status strings (kept for telemetry back-compat). */
export const TOOL_SCHEMA_STATUS = Object.freeze({
  VERIFIED: 'verified',
  SCHEMA_CHANGED: 'schema_changed',
  MISSING_IN_HOST: 'missing_in_host',
  UNKNOWN_HOST_TOOL: 'unknown_host_tool',
  SCOPE_UNKNOWN: 'scope_unknown',
  REGISTRY_UNAVAILABLE: 'registry_unavailable'
})

/** Three-state registry verdict (0.6.1). */
export const REGISTRY_STATE = Object.freeze({
  VERIFIED: 'verified',
  REJECTED: 'rejected',
  UNKNOWN: 'unknown'
})

/** Reason codes for the state; distinct from skip-reason counters. */
export const REGISTRY_REASON = Object.freeze({
  SCHEMA_MATCH: 'schema_match',
  SCHEMA_MISMATCH: 'schema_mismatch',
  CONFIRMED_ABSENT: 'confirmed_absent',
  SCOPE_VISIBILITY_UNKNOWN: 'scope_visibility_unknown',
  UNVERIFIED_TOOL: 'unverified_tool',
  REGISTRY_UNAVAILABLE: 'registry_unavailable'
})

/**
 * Names confirmed absent by the GLOBAL cordis_inspect snapshot (58 tools).
 * These are the only names we may reject as "missing" from a scoped view — a
 * legacy name explicitly recorded as not present in the authoritative snapshot.
 * Diagnostic hints only; they never map one name onto another.
 */
export const LEGACY_TOOL_NAME_HINTS = Object.freeze({
  ops_bash: { historicalName: 'ops_bash', observedCurrentCandidate: 'pwsh', autoMapped: false, confirmedAbsentGlobally: true, note: 'absent from global snapshot; configure the real host name explicitly after verification' },
  ops_grep: { historicalName: 'ops_grep', observedCurrentCandidate: 'grep', autoMapped: false, confirmedAbsentGlobally: true, note: 'absent from global snapshot; configure the real host name explicitly after verification' },
  ops_glob: { historicalName: 'ops_glob', observedCurrentCandidate: 'glob', autoMapped: false, confirmedAbsentGlobally: true, note: 'absent from global snapshot; configure the real host name explicitly after verification' },
  ops_inspect_local_file: { historicalName: 'ops_inspect_local_file', observedCurrentCandidate: null, autoMapped: false, confirmedAbsentGlobally: true, note: 'absent from global snapshot; no current counterpart verified' },
  ops_status: { historicalName: 'ops_status', observedCurrentCandidate: null, autoMapped: false, confirmedAbsentGlobally: true, note: 'absent from global snapshot; no current counterpart verified' },
  list_dir: { historicalName: 'list_dir', observedCurrentCandidate: 'glob', autoMapped: false, confirmedAbsentGlobally: true, note: 'absent from global snapshot; portable fallback name' }
})

const KNOWN_ABSENT = new Set(Object.keys(LEGACY_TOOL_NAME_HINTS))

export function canonicalizeSchema(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalizeSchema)
  const out = {}
  for (const key of Object.keys(value).sort()) out[key] = canonicalizeSchema(value[key])
  return out
}

export function schemaHashOfParameters(parameters) {
  return crypto.createHash('sha256')
    .update(JSON.stringify(canonicalizeSchema(parameters || {})), 'utf8')
    .digest('hex')
}

export function toolSchemaHash(definition) {
  if (!definition || typeof definition !== 'object') return ''
  try { return schemaHashOfParameters(definition.parameters) } catch { return '' }
}

function configuredNamesOf(cfg) {
  const names = new Set()
  const add = (list) => {
    if (!Array.isArray(list)) return
    for (const item of list) if (typeof item === 'string' && item) names.add(item)
  }
  if (cfg && typeof cfg === 'object') {
    add(cfg.allowTools)
    add(cfg.batchAllowedTools)
    add(cfg.batchRetryTools)
    add(cfg.sensitiveTools)
    add(cfg.skipTools)
    add(cfg.strictTools)
    if (cfg.toolOverrides && typeof cfg.toolOverrides === 'object') add(Object.keys(cfg.toolOverrides))
  }
  return names
}

/**
 * Compression-admission configuration, separate from batch/skip lists.
 * 0.6.1 post-audit BUG A: this MUST mirror policy.isToolAllowed's allowlist
 * semantics, otherwise a tool admitted by `allowAllTools`/`allowTools:['*']`
 * at the policy layer is wrongly rejected at the adapter layer. We expose
 * `allows(name)` so every downgrade gate shares one wildcard-aware check.
 */
function compressionConfigOf(cfg) {
  const names = new Set()
  let wildcard = false
  if (cfg && cfg.allowAllTools === true) wildcard = true
  if (cfg && Array.isArray(cfg.allowTools)) {
    for (const item of cfg.allowTools) {
      if (typeof item !== 'string' || !item) continue
      if (item === '*') wildcard = true
      else names.add(item)
    }
  }
  if (cfg && cfg.toolOverrides && typeof cfg.toolOverrides === 'object') {
    for (const [name, override] of Object.entries(cfg.toolOverrides)) {
      if (override && override.enabled === true) names.add(name)
    }
  }
  return {
    names,
    wildcard,
    allows(name) { return wildcard || names.has(String(name)) }
  }
}

/**
 * Legacy classifier kept for API compatibility with 0.6.0 tests/callers.
 * It classifies an OBSERVED definition only; absence handling lives in the
 * three-state verdict below.
 */
export function classifyToolDefinition(name, definition, registryAvailable = true) {
  if (!registryAvailable) {
    return { name, status: TOOL_SCHEMA_STATUS.REGISTRY_UNAVAILABLE, verified: false, schemaHash: '', baselineHash: HOST_TOOL_BASELINE[name] || '' }
  }
  const baselineHash = HOST_TOOL_BASELINE[name] || ''
  if (!definition) {
    // Absence from a scoped view is no longer asserted as missing-in-host;
    // callers that need the truth value must use the verdict path.
    return { name, status: TOOL_SCHEMA_STATUS.SCOPE_UNKNOWN, verified: false, schemaHash: '', baselineHash }
  }
  const schemaHash = toolSchemaHash(definition)
  if (!baselineHash) {
    return { name, status: TOOL_SCHEMA_STATUS.UNKNOWN_HOST_TOOL, verified: false, schemaHash, baselineHash: '' }
  }
  if (schemaHash !== baselineHash) {
    return { name, status: TOOL_SCHEMA_STATUS.SCHEMA_CHANGED, verified: false, schemaHash, baselineHash }
  }
  return { name, status: TOOL_SCHEMA_STATUS.VERIFIED, verified: true, schemaHash, baselineHash }
}

function verdictOf(state, reason, extra) {
  const out = {
    state,
    verdict: state,
    ok: state !== REGISTRY_STATE.REJECTED,
    verified: state === REGISTRY_STATE.VERIFIED,
    reason,
    skipReason: null,
    // Legacy counter aliases so 0.6.0 dashboards keep working; the optimizer
    // bumps these in addition to the primary skipReason (never double-counting
    // a STATE — these are skip-reason diagnostics only).
    extraSkipReasons: [],
    downgradeEligible: false,
    definitionSource: 'none',
    status: null,
    detail: null
  }
  return Object.assign(out, extra || {})
}

export function createToolAdapter(ctx, cfg, options = {}) {
  const onChange = options && typeof options.onChange === 'function' ? options.onChange : null
  // Test-only / advanced: an authoritative GLOBAL view where absence really
  // means absent. DSH's ctx.tools.getAll() is NOT flagged authoritative.
  const authoritativeView = options && options.authoritativeView === true
  const downgradeEnabled = cfg && cfg.toolRegistryUnknownDowngrade !== false
  const allowUnverified = cfg && cfg.allowUnverifiedTools === true
  const compressionConfig = compressionConfigOf(cfg)
  let registry = {
    available: false,
    observedAt: null,
    error: null,
    definitions: new Map(),
    statuses: new Map()
  }
  let summary = null

  function refresh(trigger) {
    const observedAt = new Date().toISOString()
    let definitions = new Map()
    let available = false
    let error = null
    try {
      if (ctx && ctx.tools && typeof ctx.tools.getAll === 'function') {
        const listed = ctx.tools.getAll()
        if (Array.isArray(listed)) {
          available = true
          for (const def of listed) {
            if (def && typeof def.name === 'string' && def.name) definitions.set(def.name, def)
          }
        } else {
          error = 'ctx.tools.getAll() returned non-array'
        }
      }
    } catch (e) {
      available = false
      error = e && e.message ? String(e.message).slice(0, 200) : String(e).slice(0, 200)
    }
    const statuses = new Map()
    for (const name of definitions.keys()) statuses.set(name, classifyToolDefinition(name, definitions.get(name), true))
    registry = { available, observedAt, error, definitions, statuses }

    const allConfigured = configuredNamesOf(cfg)
    const configuredMissing = []
    const configuredMissingHints = []
    const configuredVerified = []
    const configuredPresent = []
    const configuredScopeUnknown = []
    for (const name of [...allConfigured].sort()) {
      if (available) {
        const def = definitions.get(name)
        if (!def) {
          // Absence from a scoped view is not proof of absence. Only names
          // recorded absent in the GLOBAL snapshot are reported as missing.
          if (KNOWN_ABSENT.has(name)) {
            configuredMissing.push(name)
            const hint = LEGACY_TOOL_NAME_HINTS[name]
            if (hint) configuredMissingHints.push({ name, ...hint })
          } else {
            configuredScopeUnknown.push(name)
          }
          continue
        }
        const st = classifyToolDefinition(name, def, true)
        configuredPresent.push(name)
        if (st.verified) configuredVerified.push(name)
      } else {
        configuredScopeUnknown.push(name)
      }
    }
    const hostNames = [...definitions.keys()].sort()
    const hostPresentNotConfigured = available
      ? hostNames.filter(name => !compressionConfig.allows(name) && !allConfigured.has(name))
      : []
    const schemaChangedTools = []
    const unknownHostTools = []
    let verifiedToolCount = 0
    if (available) {
      for (const [name, st] of statuses) {
        if (st.status === TOOL_SCHEMA_STATUS.VERIFIED) verifiedToolCount++
        else if (st.status === TOOL_SCHEMA_STATUS.SCHEMA_CHANGED) schemaChangedTools.push(name)
        else if (st.status === TOOL_SCHEMA_STATUS.UNKNOWN_HOST_TOOL) unknownHostTools.push(name)
      }
    }
    const configuredCount = available ? allConfigured.size : 0
    summary = {
      baselineObservedAt: HOST_TOOL_BASELINE_OBSERVED_AT,
      baselineToolCount: HOST_TOOL_BASELINE_COUNT,
      registry: {
        available,
        observedAt,
        source: available ? 'ctx.tools.getAll' : 'unavailable',
        viewScope: available ? 'scope_limited' : 'unavailable',
        authoritativeView,
        error,
        hostRegisteredToolCount: definitions.size,
        verifiedToolCount,
        schemaChangedCount: schemaChangedTools.length,
        unknownRegisteredCount: unknownHostTools.length,
        configuredToolCount: configuredCount,
        configuredVerifiedCount: available ? configuredVerified.length : 0,
        configuredPresentCount: available ? configuredPresent.length : 0,
        configuredScopeUnknownInView: configuredScopeUnknown,
        configuredMissingInHost: configuredMissing,
        configuredMissingHints,
        hostPresentNotConfigured,
        schemaChangedTools,
        unknownHostTools,
        matchRatePct: available && configuredCount > 0
          ? +(configuredVerified.length / configuredCount * 100).toFixed(1)
          : null,
        note: available
          ? 'getAll() is a scope-limited view; absence is reported as scope_unknown, never as missing-in-host. verified = observed definition + schema SHA-256 equals the global audited snapshot.'
          : 'host registry unavailable (ctx.tools.getAll missing or failed); unknown verdict applies with controlled downgrade'
      }
    }
    return summary
  }

  function getSummary() { return summary || refresh('summary') }

  /**
   * Three-state verdict for one tool.
   * @param {string} toolName
   * @param {object} [execInfo] optional `exec` from tools/post-execute; when it
   *        carries `.definition`, that definition is direct proof of registration
   *        and is schema-checked first.
   */
  function verify(toolName, execInfo) {
    if (!summary) refresh('verify')
    const name = String(toolName || '')

    // Evidence is gathered BEFORE any registry-availability decision.
    // 0.6.1 post-audit BUG B: exec.definition is the strongest existence proof
    // (the host resolved and dispatched it) and remains valid even when the
    // scoped getAll() view is unavailable. An early `registry.available` return
    // used to discard it, which let a schema-drifted tool downgrade to UNKNOWN
    // instead of being REJECTED — violating "never downgrade a schema mismatch".
    let execDef = null
    try {
      if (execInfo && execInfo.definition && execInfo.definition.name === name) execDef = execInfo.definition
    } catch { /* ignore malformed exec */ }
    const viewDef = registry.available ? (registry.definitions.get(name) || null) : null
    const definition = execDef || viewDef
    const definitionSource = execDef ? 'exec.definition' : viewDef ? 'getAll.view' : 'none'

    if (definition) {
      const baselineHash = HOST_TOOL_BASELINE[name] || ''
      const schemaHash = toolSchemaHash(definition)
      if (!baselineHash) {
        // Observed but not in the audited snapshot: schema cannot be confirmed.
        // Requires explicit opt-in; never an automatic downgrade.
        return verdictOf(REGISTRY_STATE.UNKNOWN, REGISTRY_REASON.UNVERIFIED_TOOL, {
          status: TOOL_SCHEMA_STATUS.UNKNOWN_HOST_TOOL,
          skipReason: allowUnverified ? null : 'skippedUnverifiedTool',
          downgradeEligible: Boolean(allowUnverified && downgradeEnabled && compressionConfig.allows(name)),
          definitionSource,
          detail: { schemaHash, baselineHash: '' }
        })
      }
      if (schemaHash !== baselineHash) {
        // Confirmed schema mismatch on a real definition — NEVER downgrade.
        return verdictOf(REGISTRY_STATE.REJECTED, REGISTRY_REASON.SCHEMA_MISMATCH, {
          status: TOOL_SCHEMA_STATUS.SCHEMA_CHANGED,
          // Primary reason keeps the 0.6.0 name for back-compat; the new
          // skippedSchemaMismatch counter is bumped alongside it.
          skipReason: 'skippedSchemaChanged',
          extraSkipReasons: ['skippedSchemaMismatch'],
          downgradeEligible: false,
          definitionSource,
          detail: { schemaHash, baselineHash }
        })
      }
      return verdictOf(REGISTRY_STATE.VERIFIED, REGISTRY_REASON.SCHEMA_MATCH, {
        status: TOOL_SCHEMA_STATUS.VERIFIED,
        skipReason: null,
        definitionSource,
        detail: { schemaHash, baselineHash }
      })
    }

    // No definition observed from either evidence source. Now — and only now —
    // does registry availability matter.
    if (!registry.available) {
      // Legacy allowlist behavior, but now wildcard-aware (BUG A): a tool
      // admitted by allowAllTools/'*' at the policy layer is admitted here too.
      return verdictOf(REGISTRY_STATE.UNKNOWN, REGISTRY_REASON.REGISTRY_UNAVAILABLE, {
        status: TOOL_SCHEMA_STATUS.REGISTRY_UNAVAILABLE,
        skipReason: null,
        downgradeEligible: Boolean(downgradeEnabled && compressionConfig.allows(name)),
        definitionSource,
        detail: { baselineHash: HOST_TOOL_BASELINE[name] || '' }
      })
    }

    // No definition observed in this scope-limited view, no exec.definition.
    // Only two things can CONFIRM absence:
    //   (a) an authoritative global view was supplied and the name is absent;
    //   (b) the name is a legacy name recorded absent in the global snapshot.
    if (authoritativeView || KNOWN_ABSENT.has(name)) {
      const hint = LEGACY_TOOL_NAME_HINTS[name]
      return verdictOf(REGISTRY_STATE.REJECTED, REGISTRY_REASON.CONFIRMED_ABSENT, {
        status: TOOL_SCHEMA_STATUS.MISSING_IN_HOST,
        skipReason: 'skippedUnregisteredTool',
        downgradeEligible: false,
        definitionSource,
        detail: { baselineHash: HOST_TOOL_BASELINE[name] || '', hint: hint || null }
      })
    }

    // Everything else is genuinely unknown — NOT unregistered.
    return verdictOf(REGISTRY_STATE.UNKNOWN, REGISTRY_REASON.SCOPE_VISIBILITY_UNKNOWN, {
      status: TOOL_SCHEMA_STATUS.SCOPE_UNKNOWN,
      skipReason: downgradeEnabled && compressionConfig.allows(name) ? null : 'skippedRegistryUnknown',
      downgradeEligible: Boolean(downgradeEnabled && compressionConfig.allows(name)),
      definitionSource,
      detail: { baselineHash: HOST_TOOL_BASELINE[name] || '', inBaseline: Boolean(HOST_TOOL_BASELINE[name]) }
    })
  }

  function schemaForTool(toolName) {
    return registry.definitions.get(toolName) || null
  }

  function statusOf(toolName, execInfo) {
    if (!summary) refresh('status')
    // 0.6.1 post-audit BUG B: do not short-circuit on registry availability;
    // verify() already handles exec.definition even when getAll is unavailable,
    // so the displayed schemaStatus stays consistent with the actual verdict.
    const v = verify(toolName, execInfo)
    return { name: toolName, status: v.status, verified: v.verified }
  }

  const adapter = {
    refresh,
    getSummary,
    verify,
    statusOf,
    schemaForTool,
    get registryAvailable() { return registry.available },
    get registeredNames() { return [...registry.definitions.keys()] }
  }

  refresh('init')
  if (ctx && typeof ctx.on === 'function') {
    try {
      ctx.on('tools/change', () => {
        try {
          const next = refresh('tools/change')
          if (onChange) onChange(next)
        } catch { /* adapter observation must never break host tool registry */ }
      })
    } catch { /* optional event */ }
  }

  return adapter
}
