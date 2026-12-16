/**
 * Configuration defaults, compression presets and normalization for
 * dsh-tool-optimizer. Pure module: no I/O, no host imports.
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
    minSavingChars: 250,
    keepRatioMax: 0.85
  }
}

export const DEFAULTS = {
  enabled: true,
  shadowMode: false,
  profile: 'balanced',
  // batch_tools
  batchTool: true,
  batchMaxCalls: 8,
  batchBlockedTools: ['batch_tools', 'ask_user_question', 'present', 'send_message', 'read_image'],
  batchAllowedTools: [],
  batchWorkflowGuidance: true,
  // tool-result optimizer
  dedupe: true,
  dedupeTtlMs: 600000,
  denoise: true,
  jsonCompact: true,
  jsonTable: true,
  maxSpillBytes: 4000000,
  skipTools: ['read', 'write', 'edit', 'apply_patch', 'read_image', 'compress'],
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
  minSavingChars: [1, 1000000],
  keepRatioMax: [0.1, 0.98],
  dedupeTtlMs: [0, 86400000],
  maxSpillBytes: [1000, 100000000],
  batchMaxCalls: [1, 16],
  callLogMaxBytes: [4096, 100000000]
}
const INTEGER_KEYS = new Set(['minChars', 'errorMinChars', 'budgetChars', 'headLines', 'tailLines', 'maxErrorLines', 'maxLineChars', 'minSavingChars', 'dedupeTtlMs', 'maxSpillBytes', 'batchMaxCalls', 'callLogMaxBytes'])
const TOOL_OVERRIDE_KEYS = new Set([
  'enabled', 'minChars', 'errorMinChars', 'budgetChars', 'headLines', 'tailLines',
  'maxErrorLines', 'maxLineChars', 'minSavingChars', 'keepRatioMax', 'maxSpillBytes',
  'denoise', 'jsonCompact', 'jsonTable', 'dedupe', 'dedupeTtlMs'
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
  if (!Array.isArray(cfg.skipTools)) cfg.skipTools = DEFAULTS.skipTools.slice()
  if (!Array.isArray(cfg.batchBlockedTools)) cfg.batchBlockedTools = DEFAULTS.batchBlockedTools.slice()
  if (!Array.isArray(cfg.batchAllowedTools)) cfg.batchAllowedTools = []
  cfg.skipTools = cfg.skipTools.map(String)
  cfg.batchBlockedTools = cfg.batchBlockedTools.map(String)
  cfg.batchAllowedTools = cfg.batchAllowedTools.map(String)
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
  cfg.batchTool = cfg.batchTool !== false
  cfg.batchWorkflowGuidance = cfg.batchWorkflowGuidance !== false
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
