/**
 * Configuration defaults, compression presets and normalization for
 * dsh-tool-optimizer 0.3.x. Pure module: no I/O, no host imports.
 */

export const PRESETS = {
  conservative: {
    minChars: 1500,
    errorMinChars: 4000,
    budgetChars: 12000,
    headLines: 110,
    tailLines: 50,
    maxErrorLines: 40,
    maxLineChars: 400,
    maxSampleLines: 20,
    minSavingChars: 600,
    keepRatioMax: 0.75
  },
  balanced: {
    minChars: 1500,
    errorMinChars: 4000,
    budgetChars: 8000,
    headLines: 80,
    tailLines: 35,
    maxErrorLines: 30,
    maxLineChars: 320,
    maxSampleLines: 12,
    minSavingChars: 300,
    keepRatioMax: 0.80
  },
  aggressive: {
    minChars: 1000,
    errorMinChars: 3000,
    budgetChars: 5000,
    headLines: 55,
    tailLines: 25,
    maxErrorLines: 25,
    maxLineChars: 260,
    maxSampleLines: 8,
    minSavingChars: 250,
    keepRatioMax: 0.85
  }
}

// Current host-registered real tool names verified by the audited snapshot.
// Legacy ops_* / list_dir names are intentionally absent: they are not
// registered in the current host and are reported as configured-missing.
// Shell (pwsh) is NOT admitted to batching or retry by default.
export const DEFAULT_BATCH_ALLOWED_TOOLS = [
  'glob', 'grep', 'read', 'job_list', 'job_output', 'list_agents',
  'web_fetch', 'web_search'
]

export const DEFAULTS = {
  enabled: true,
  shadowMode: false,
  profile: 'balanced',
  // tool admission: real verified names only; unknown/unverified tools are
  // reported and skipped by the runtime adapter.
  allowTools: ['web_fetch', 'web_search', 'pwsh', 'grep', 'glob'],
  allowAllTools: false,
  // Registry verification is conservative by default; when the host does not
  // expose getAll(), the adapter degrades to registry-unavailable mode.
  toolRegistryVerify: true,
  allowUnverifiedTools: false,
  // 0.6.1: when the live getAll() scope view cannot confirm a tool, allow a
  // controlled downgrade for allowTools entries (never grants batch/retry and
  // never downgrades a confirmed schema mismatch). Set false to disable.
  toolRegistryUnknownDowngrade: true,
  sensitiveTools: [],
  skipTools: ['read', 'write', 'edit', 'apply_patch', 'read_image', 'compress', 'batch_tools', 'send_message'],
  preservePatterns: [],
  optimizeErrorResults: false,
  failureBackoffMs: 120000,
  expandTool: true,
  // batch_tools (0.5.0: task scheduling)
  batchTool: true,
  batchMaxCalls: 8,
  batchBlockedTools: ['batch_tools', 'ask_user_question', 'present', 'send_message', 'read_image', 'screenshot'],
  batchAllowedTools: DEFAULT_BATCH_ALLOWED_TOOLS.slice(),
  batchWorkflowGuidance: true,
  batchLog: true,
  batchLogFile: '',
  batchLogMaxBytes: 1000000,
  batchScheduling: true,
  batchMaxRetries: 0,
  batchRetrySideEffects: false,
  // Automatic retry is limited to tools explicitly declared safe to retry.
  // Extending batchAllowedTools alone does NOT grant retry permission.
  batchRetryTools: DEFAULT_BATCH_ALLOWED_TOOLS.slice(),
  batchDedupe: true,
  batchMaxParallel: 0,
  // strategy router (0.5.0)
  strategyRouter: true,
  uncertainSkip: true,
  searchWindow: true,
  searchTopResults: 5,
  sectionIndex: true,
  indexThresholdChars: 6000,
  // token budgets (0.5.0)
  maxResultTokens: 0,
  maxTurnOutputTokens: 0,
  repeatToolWarnAfter: 5,
  // quality protection (0.5.0)
  qualityProtect: true,
  allowOmittedErrors: false,
  strictMode: false,
  strictTools: [],
  // tool-result optimizer
  dedupe: true,
  dedupeTtlMs: 600000,
  denoise: true,
  jsonCompact: true,
  jsonTable: true,
  maxSpillBytes: 4000000,
  spillRetentionMs: 7 * 24 * 60 * 60 * 1000,
  maxSpillTotalBytes: 200 * 1024 * 1024,
  spillCleanupIntervalMs: 60 * 60 * 1000,
  toolOverrides: {},
  // telemetry
  callLog: true,
  callLogFile: '',
  callLogMaxBytes: 1000000,
  spillDir: '',
  statsFile: ''
}

const NUMERIC_BOUNDS = {
  minChars: [0, 1000000],
  errorMinChars: [0, 1000000],
  budgetChars: [600, 200000],
  headLines: [1, 1000],
  tailLines: [0, 1000],
  maxErrorLines: [0, 200],
  maxLineChars: [80, 4000],
  maxSampleLines: [0, 200],
  minSavingChars: [1, 1000000],
  keepRatioMax: [0.1, 0.98],
  dedupeTtlMs: [0, 86400000],
  failureBackoffMs: [0, 3600000],
  maxSpillBytes: [1000, 100000000],
  spillRetentionMs: [0, 365 * 24 * 60 * 60 * 1000],
  maxSpillTotalBytes: [10000, 1000000000000],
  spillCleanupIntervalMs: [0, 86400000],
  batchMaxCalls: [1, 16],
  callLogMaxBytes: [4096, 100000000],
  batchLogMaxBytes: [4096, 100000000],
  searchTopResults: [1, 20],
  indexThresholdChars: [1000, 1000000],
  maxResultTokens: [0, 500000],
  maxTurnOutputTokens: [0, 2000000],
  repeatToolWarnAfter: [0, 100],
  batchMaxRetries: [0, 3],
  batchMaxParallel: [0, 16]
}
const INTEGER_KEYS = new Set([
  'minChars', 'errorMinChars', 'budgetChars', 'headLines', 'tailLines', 'maxErrorLines',
  'maxLineChars', 'maxSampleLines', 'minSavingChars', 'dedupeTtlMs', 'failureBackoffMs', 'maxSpillBytes',
  'spillRetentionMs', 'maxSpillTotalBytes', 'spillCleanupIntervalMs', 'batchMaxCalls',
  'callLogMaxBytes', 'batchLogMaxBytes', 'searchTopResults', 'indexThresholdChars',
  'maxResultTokens', 'maxTurnOutputTokens', 'repeatToolWarnAfter', 'batchMaxRetries', 'batchMaxParallel'
])
const TOOL_OVERRIDE_KEYS = new Set([
  'enabled', 'minChars', 'errorMinChars', 'budgetChars', 'headLines', 'tailLines',
  'maxErrorLines', 'maxLineChars', 'maxSampleLines', 'minSavingChars', 'keepRatioMax', 'maxSpillBytes',
  'denoise', 'jsonCompact', 'jsonTable', 'dedupe', 'dedupeTtlMs', 'optimizeErrorResults',
  'maxResultTokens', 'maxTurnOutputTokens', 'strict'
])

function clampValue(key, value) {
  const bounds = NUMERIC_BOUNDS[key]
  if (!bounds) return value
  const num = Number(value)
  if (!Number.isFinite(num)) return undefined
  let out = Math.min(bounds[1], Math.max(bounds[0], num))
  if (INTEGER_KEYS.has(key)) out = Math.round(out)
  return out
}

function normalizeToolOverride(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!TOOL_OVERRIDE_KEYS.has(key) || value === undefined) continue
    if (typeof value === 'boolean') { out[key] = value; continue }
    const clamped = clampValue(key, value)
    if (clamped !== undefined) out[key] = clamped
  }
  return out
}

function stringArray(value, fallback) {
  if (!Array.isArray(value)) return fallback.slice()
  return value.filter(Boolean).map(String)
}

function validPatterns(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) continue
    try { new RegExp(item, 'm'); out.push(item) } catch { /* ignore invalid regex */ }
  }
  return out
}

/** Resolve preset + explicit keys into a normalized config object. */
export function normalizeConfig(rawConfig) {
  const raw = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const profileName = typeof raw.profile === 'string' && PRESETS[raw.profile] ? raw.profile : DEFAULTS.profile
  const cfg = { ...DEFAULTS, ...PRESETS[profileName], profile: profileName }
  const configurableKeys = new Set([...Object.keys(DEFAULTS), ...Object.keys(PRESETS.balanced)])
  for (const key of configurableKeys) {
    if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined) cfg[key] = raw[key]
  }
  for (const key of Object.keys(NUMERIC_BOUNDS)) {
    const clamped = clampValue(key, cfg[key])
    cfg[key] = clamped === undefined ? DEFAULTS[key] : clamped
  }
  cfg.allowTools = stringArray(cfg.allowTools, DEFAULTS.allowTools)
  cfg.sensitiveTools = stringArray(cfg.sensitiveTools, DEFAULTS.sensitiveTools)
  cfg.skipTools = stringArray(cfg.skipTools, DEFAULTS.skipTools)
  cfg.batchBlockedTools = stringArray(cfg.batchBlockedTools, DEFAULTS.batchBlockedTools)
  cfg.batchAllowedTools = stringArray(cfg.batchAllowedTools, DEFAULTS.batchAllowedTools)
  cfg.batchRetryTools = stringArray(cfg.batchRetryTools, DEFAULTS.batchRetryTools)
  cfg.strictTools = stringArray(cfg.strictTools, DEFAULTS.strictTools)
  if (cfg.batchAllowedTools.length === 0) cfg.batchAllowedTools = DEFAULTS.batchAllowedTools.slice()
  cfg.preservePatterns = validPatterns(cfg.preservePatterns)
  const overrides = {}
  if (raw.toolOverrides && typeof raw.toolOverrides === 'object' && !Array.isArray(raw.toolOverrides)) {
    for (const [tool, value] of Object.entries(raw.toolOverrides)) {
      const normalized = normalizeToolOverride(value)
      if (Object.keys(normalized).length > 0) overrides[tool] = normalized
    }
  }
  cfg.toolOverrides = overrides
  cfg.enabled = cfg.enabled !== false
  cfg.shadowMode = cfg.shadowMode === true
  cfg.allowAllTools = cfg.allowAllTools === true
  cfg.toolRegistryVerify = cfg.toolRegistryVerify !== false
  cfg.allowUnverifiedTools = cfg.allowUnverifiedTools === true
  cfg.toolRegistryUnknownDowngrade = cfg.toolRegistryUnknownDowngrade !== false
  cfg.optimizeErrorResults = cfg.optimizeErrorResults === true
  cfg.expandTool = cfg.expandTool !== false
  cfg.batchTool = cfg.batchTool !== false
  cfg.batchWorkflowGuidance = cfg.batchWorkflowGuidance !== false
  cfg.batchLog = cfg.batchLog !== false
  cfg.batchScheduling = cfg.batchScheduling !== false
  cfg.batchRetrySideEffects = cfg.batchRetrySideEffects === true
  cfg.batchDedupe = cfg.batchDedupe !== false
  cfg.strategyRouter = cfg.strategyRouter !== false
  cfg.uncertainSkip = cfg.uncertainSkip !== false
  cfg.searchWindow = cfg.searchWindow !== false
  cfg.sectionIndex = cfg.sectionIndex !== false
  cfg.qualityProtect = cfg.qualityProtect !== false
  cfg.allowOmittedErrors = cfg.allowOmittedErrors === true
  cfg.strictMode = cfg.strictMode === true
  cfg.dedupe = cfg.dedupe !== false
  cfg.denoise = cfg.denoise !== false
  cfg.jsonCompact = cfg.jsonCompact !== false
  cfg.jsonTable = cfg.jsonTable !== false
  cfg.callLog = cfg.callLog !== false
  cfg.profile = profileName
  return cfg
}

/** Merge per-tool overrides over the normalized base config. */
export function configForTool(cfg, toolName) {
  const override = cfg.toolOverrides && cfg.toolOverrides[toolName]
  if (!override) return cfg
  return { ...cfg, ...override }
}
