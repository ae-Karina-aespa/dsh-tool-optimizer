/**
 * Runtime host-tool adapter / registry verification (0.6.0, unreleased).
 *
 * Separation of concerns:
 *   - registry observation: read only, from ctx.tools.getAll() when the host
 *     exposes it; never calls or registers a host tool and never changes host
 *     execution permissions;
 *   - verification: a tool is "verified" only when the live registration name
 *     and its normalized parameter-schema SHA-256 match the static audited
 *     snapshot (host-tool-baseline.js);
 *   - admission remains in policy/optimizer (skipTools / sensitive / override /
 *     allowTools). This module never grants permission and never maps a legacy
 *     name onto a new tool automatically.
 *
 * Unknown tools, configured names absent from the live registry, and schema
 * hash changes are reported conservatively with explicit skip reasons. When a
 * host does not expose getAll(), the adapter degrades to registry_unavailable
 * and does not add an extra skip gate (legacy allowlist behavior).
 */

import crypto from 'node:crypto'
import {
  HOST_TOOL_BASELINE,
  HOST_TOOL_BASELINE_COUNT,
  HOST_TOOL_BASELINE_OBSERVED_AT
} from './host-tool-baseline.js'

export const TOOL_SCHEMA_STATUS = Object.freeze({
  VERIFIED: 'verified',
  SCHEMA_CHANGED: 'schema_changed',
  MISSING_IN_HOST: 'missing_in_host',
  UNKNOWN_HOST_TOOL: 'unknown_host_tool',
  REGISTRY_UNAVAILABLE: 'registry_unavailable'
})

/** Diagnostic hints only: NEVER used by admission or alias mapping. */
export const LEGACY_TOOL_NAME_HINTS = Object.freeze({
  ops_bash: { historicalName: 'ops_bash', observedCurrentCandidate: 'pwsh', autoMapped: false, note: 'absent from current snapshot; configure the real host name explicitly after verification' },
  ops_grep: { historicalName: 'ops_grep', observedCurrentCandidate: 'grep', autoMapped: false, note: 'absent from current snapshot; configure the real host name explicitly after verification' },
  ops_glob: { historicalName: 'ops_glob', observedCurrentCandidate: 'glob', autoMapped: false, note: 'absent from current snapshot; configure the real host name explicitly after verification' },
  ops_inspect_local_file: { historicalName: 'ops_inspect_local_file', observedCurrentCandidate: null, autoMapped: false, note: 'absent from current snapshot; no current counterpart verified' },
  ops_status: { historicalName: 'ops_status', observedCurrentCandidate: null, autoMapped: false, note: 'absent from current snapshot; no current counterpart verified' },
  list_dir: { historicalName: 'list_dir', observedCurrentCandidate: 'glob', autoMapped: false, note: 'absent from current snapshot; portable fallback name' }
})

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

/** Compression-admission configuration names, separate from batch/skip lists. */
function compressionConfiguredNamesOf(cfg) {
  const names = new Set()
  if (cfg && Array.isArray(cfg.allowTools)) {
    for (const item of cfg.allowTools) if (typeof item === 'string' && item) names.add(item)
  }
  if (cfg && cfg.toolOverrides && typeof cfg.toolOverrides === 'object') {
    for (const [name, override] of Object.entries(cfg.toolOverrides)) {
      if (override && override.enabled === true) names.add(name)
    }
  }
  return names
}

export function classifyToolDefinition(name, definition, registryAvailable = true) {
  if (!registryAvailable) {
    return { name, status: TOOL_SCHEMA_STATUS.REGISTRY_UNAVAILABLE, verified: false, schemaHash: '', baselineHash: HOST_TOOL_BASELINE[name] || '' }
  }
  const baselineHash = HOST_TOOL_BASELINE[name] || ''
  if (!definition) {
    return { name, status: TOOL_SCHEMA_STATUS.MISSING_IN_HOST, verified: false, schemaHash: '', baselineHash }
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

export function createToolAdapter(ctx, cfg, options = {}) {
  const onChange = options && typeof options.onChange === 'function' ? options.onChange : null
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

    const compressionConfigured = compressionConfiguredNamesOf(cfg)
    const allConfigured = configuredNamesOf(cfg)
    const configuredMissing = []
    const configuredMissingHints = []
    const configuredVerified = []
    const configuredPresent = []
    for (const name of [...allConfigured].sort()) {
      if (available) {
        const st = classifyToolDefinition(name, definitions.get(name), true)
        if (st.status === TOOL_SCHEMA_STATUS.MISSING_IN_HOST) {
          configuredMissing.push(name)
          const hint = LEGACY_TOOL_NAME_HINTS[name]
          if (hint) configuredMissingHints.push({ name, ...hint })
        } else {
          configuredPresent.push(name)
          if (st.verified) configuredVerified.push(name)
        }
      } else {
        // No registry available: report without inventing verification.
        if (!definitions.has(name)) configuredMissing.push(name)
      }
    }
    const hostNames = [...definitions.keys()].sort()
    const hostPresentNotConfigured = available
      ? hostNames.filter(name => !compressionConfigured.has(name) && !allConfigured.has(name))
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
        error,
        hostRegisteredToolCount: definitions.size,
        verifiedToolCount,
        schemaChangedCount: schemaChangedTools.length,
        unknownRegisteredCount: unknownHostTools.length,
        configuredToolCount: configuredCount,
        configuredVerifiedCount: available ? configuredVerified.length : 0,
        configuredPresentCount: available ? configuredPresent.length : 0,
        configuredMissingInHost: configuredMissing,
        configuredMissingHints,
        hostPresentNotConfigured,
        schemaChangedTools,
        unknownHostTools,
        matchRatePct: available && configuredCount > 0
          ? +(configuredVerified.length / configuredCount * 100).toFixed(1)
          : null,
        note: available
          ? 'verified = registered name + normalized parameter-schema SHA-256 equals the audited snapshot; this is diagnostic, not a permission grant'
          : 'host registry unavailable (ctx.tools.getAll missing or failed); no extra verification gate applied'
      }
    }
    return summary
  }

  function getSummary() { return summary || refresh('summary') }

  function verify(toolName) {
    if (!summary) refresh('verify')
    if (!registry.available) {
      return { ok: true, status: TOOL_SCHEMA_STATUS.REGISTRY_UNAVAILABLE, verified: false, skipReason: null }
    }
    const status = classifyToolDefinition(toolName, registry.definitions.get(toolName), true)
    if (status.verified) return { ok: true, status: status.status, verified: true, skipReason: null }
    const skipReason = status.status === TOOL_SCHEMA_STATUS.SCHEMA_CHANGED
      ? 'skippedSchemaChanged'
      : status.status === TOOL_SCHEMA_STATUS.MISSING_IN_HOST
        ? 'skippedUnregisteredTool'
        : 'skippedUnverifiedTool'
    return { ok: false, status: status.status, verified: false, skipReason, detail: status }
  }

  function schemaForTool(toolName) {
    return registry.definitions.get(toolName) || null
  }

  function statusOf(toolName) {
    if (!summary) refresh('status')
    if (!registry.available) return { name: toolName, status: TOOL_SCHEMA_STATUS.REGISTRY_UNAVAILABLE, verified: false }
    return classifyToolDefinition(toolName, registry.definitions.get(toolName), true)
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
