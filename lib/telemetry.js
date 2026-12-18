/**
 * Stats persistence + metadata-only JSONL logs (calls and batch audits).
 * No host imports; all failures are swallowed (telemetry must never break a tool call).
 *
 * 0.6.0 additions (stats version 4, backward compatible with v1/v2/v3):
 *   - stats.toolEcology: registry verification snapshot, per-tool output bytes,
 *     candidate bytes, optimized bytes, skip reasons, estimated net tokens.
 *   - stats.readbackByTool: readback attribution by source tool.
 *   - existing fields/objects and calls.jsonl semantics are preserved.
 */

import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'

const NUMERIC_STATS = [
  'hookCalls', 'lastHookAt', 'lastActionAt', 'loads', 'lastLoadAt', 'seen', 'optimized', 'deduped',
  'skippedDisabled', 'skippedDecision', 'skippedSubcall', 'skippedTool', 'skippedNotAllowed', 'skippedPolicy',
  'skippedNonText', 'skippedEmpty', 'skippedTooLarge', 'skippedErrorResult', 'skippedFailureBackoff',
  'belowMinChars', 'noCandidate', 'ratioRejected', 'minSavingRejected', 'tokenRejected',
  'bytesBefore', 'bytesAfter', 'tokensSavedEst', 'shadowOptimized', 'shadowDeduped', 'shadowTokensSavedEst',
  'losslessRewrites', 'lossyNormalized', 'lossyTruncated', 'batchToolCalls', 'batchExecutedCalls',
  'batchRejectedCalls', 'batchPartialErrors', 'batchNonTextResults', 'expandCalls', 'expandLinesReturned',
  // 0.5.0: net savings ledger, strategy routing, budgets, quality, batch scheduler
  'tokensBeforeEst', 'tokensAfterEst', 'readbackTokensEst', 'schemaOverheadTokensEst',
  'qualityRejected', 'strictSkipped', 'budgetStubbed', 'skippedUncertain', 'skippedMedia',
  'repeatToolNotices', 'budgetCapRejected', 'batchRetryCalls', 'batchWaves',
  'batchDuplicatesSkipped', 'batchDependencySkips', 'batchSavedRoundTrips', 'batchOutputBytes',
  'batchOutputTokensEst',
  // unreleased 0.5.1+ attribution counters
  'batchRetryPolicyDenied', 'spillFailed', 'finalRatioRejected', 'finalMinSavingRejected', 'finalTokenRejected',
  // 0.6.0 host-tool adapter / registry verification skips
  'skippedSchemaChanged', 'skippedUnregisteredTool', 'skippedUnverifiedTool',
  // 0.6.1 three-state registry verdict: mutually exclusive state counts
  // (registryVerified + registryRejected + registryUnknown == verify calls)
  // and its distinct skip reasons. No state is counted twice.
  'registryVerified', 'registryRejected', 'registryUnknown',
  'registryVisibilityUnknown', 'registrySchemaMismatch', 'registryConfirmedAbsent',
  'skippedSchemaMismatch', 'skippedRegistryUnknown'
]

const EMPTY_REGISTRY_SUMMARY = {
  baselineObservedAt: '',
  baselineToolCount: 0,
  available: false,
  observedAt: null,
  source: 'unavailable',
  error: null,
  hostRegisteredToolCount: 0,
  verifiedToolCount: 0,
  schemaChangedCount: 0,
  unknownRegisteredCount: 0,
  configuredToolCount: 0,
  configuredVerifiedCount: 0,
  configuredPresentCount: 0,
  configuredMissingInHost: [],
  configuredMissingHints: [],
  hostPresentNotConfigured: [],
  schemaChangedTools: [],
  unknownHostTools: [],
  matchRatePct: null,
  note: ''
}

function emptyEcoTool() {
  return {
    hookCalls: 0,
    outputBytesTotal: 0,
    seen: 0,
    candidates: 0,
    candidateBytes: 0,
    candidateAfterBytes: 0,
    optimized: 0,
    deduped: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    tokensSavedEst: 0,
    readbackCalls: 0,
    readbackTokensEst: 0,
    netTokensEst: 0,
    skipReasons: {},
    schemaStatus: 'unknown',
    registryState: 'unknown',
    registryReason: '',
    registryDefinitionSource: ''
  }
}

function freshEcology(previous) {
  const prev = previous && typeof previous === 'object' ? previous : {}
  const prevReg = prev.registry && typeof prev.registry === 'object' ? prev.registry : {}
  const registry = { ...EMPTY_REGISTRY_SUMMARY, ...prevReg }
  for (const key of ['configuredMissingInHost', 'configuredMissingHints', 'hostPresentNotConfigured', 'schemaChangedTools', 'unknownHostTools']) {
    if (!Array.isArray(registry[key])) registry[key] = []
  }
  const byTool = {}
  if (prev.byTool && typeof prev.byTool === 'object') {
    for (const [tool, ent] of Object.entries(prev.byTool)) {
      if (ent && typeof ent === 'object') byTool[tool] = { ...emptyEcoTool(), ...ent, skipReasons: ent.skipReasons && typeof ent.skipReasons === 'object' ? ent.skipReasons : {} }
    }
  }
  return {
    version: 1,
    hookEncounteredToolCount: Number(prev.hookEncounteredToolCount) || Object.keys(byTool).length,
    registry,
    byTool
  }
}

export function freshStats(previous) {
  const nowIso = new Date().toISOString()
  const base = {
    version: 4,
    since: nowIso,
    updatedAt: nowIso,
    shadowByTool: {},
    byTool: {},
    skipByTool: {},
    schemaByTool: {},
    readbackByTool: {},
    toolEcology: freshEcology(undefined)
  }
  for (const key of NUMERIC_STATS) base[key] = 0
  if (previous && typeof previous === 'object' && (previous.version === 1 || previous.version === 2 || previous.version === 3 || previous.version === 4)) {
    base.since = previous.since || base.since
    base.updatedAt = previous.updatedAt || base.updatedAt
    for (const key of NUMERIC_STATS) base[key] = Number(previous[key]) || 0
    base.shadowByTool = previous.shadowByTool && typeof previous.shadowByTool === 'object' ? previous.shadowByTool : {}
    base.byTool = previous.byTool && typeof previous.byTool === 'object' ? previous.byTool : {}
    for (const ent of Object.values(base.byTool)) {
      if (ent && typeof ent === 'object' && ent.seen === undefined) ent.seen = 0
    }
    base.skipByTool = previous.skipByTool && typeof previous.skipByTool === 'object' ? previous.skipByTool : {}
    base.schemaByTool = previous.schemaByTool && typeof previous.schemaByTool === 'object' ? previous.schemaByTool : {}
    base.readbackByTool = previous.readbackByTool && typeof previous.readbackByTool === 'object' ? previous.readbackByTool : {}
    base.toolEcology = freshEcology(previous.toolEcology)
  }
  return base
}

function createJsonlWriter(file, maxBytes) {
  let bytes = -1
  let queue = Promise.resolve()
  function note(entry, enabled) {
    if (!enabled || !file) return
    try {
      const line = JSON.stringify(entry) + '\n'
      const buf = Buffer.byteLength(line, 'utf8')
      queue = queue.then(async () => {
        await fs.mkdir(path.dirname(file), { recursive: true })
        if (bytes < 0) {
          try { bytes = (await fs.stat(file)).size } catch { bytes = 0 }
        }
        if (bytes > 0 && bytes + buf > maxBytes) {
          const old = file + '.1'
          await fs.unlink(old).catch(() => {})
          await fs.rename(file, old).catch(() => {})
          bytes = 0
        }
        await fs.appendFile(file, line, 'utf8')
        bytes += buf
      }).catch(() => {})
    } catch { /* ignore */ }
  }
  function flush() { return queue.catch(() => {}) }
  return { note, flush }
}

export function createTelemetry(cfg) {
  const statsFile = cfg.statsFile
  let stats
  try {
    stats = freshStats(JSON.parse(fsSync.readFileSync(statsFile, 'utf8')))
  } catch {
    stats = freshStats(undefined)
  }
  let saveTimer = null
  const callLogFile = cfg.callLogFile || path.join(path.dirname(statsFile), 'calls.jsonl')
  const batchLogFile = cfg.batchLogFile || path.join(path.dirname(statsFile), 'batch-calls.jsonl')
  const callWriter = createJsonlWriter(callLogFile, Number(cfg.callLogMaxBytes) || 1000000)
  const batchWriter = createJsonlWriter(batchLogFile, Number(cfg.batchLogMaxBytes) || 1000000)

  function ensureEcoTool(tool) {
    const name = String(tool || '(unknown)')
    if (!stats.toolEcology || typeof stats.toolEcology !== 'object') stats.toolEcology = freshEcology(undefined)
    const byTool = stats.toolEcology.byTool || (stats.toolEcology.byTool = {})
    if (!byTool[name]) byTool[name] = emptyEcoTool()
    return byTool[name]
  }

  function recalcEco(tool, ent) {
    ent.netTokensEst = (Number(ent.tokensSavedEst) || 0) - (Number(ent.readbackTokensEst) || 0)
    if (stats.toolEcology && typeof stats.toolEcology === 'object') {
      stats.toolEcology.hookEncounteredToolCount = Object.keys(stats.toolEcology.byTool || {}).length
    }
  }

  function bumpTool(tool, field, bytesBefore, bytesAfter, tokensSaved) {
    const name = String(tool || '(unknown)')
    const ent = stats.byTool[name] || { seen: 0, optimized: 0, deduped: 0, bytesBefore: 0, bytesAfter: 0, tokensSavedEst: 0 }
    if (ent.seen === undefined) ent.seen = 0
    ent[field] = (Number(ent[field]) || 0) + 1
    ent.bytesBefore += bytesBefore
    ent.bytesAfter += bytesAfter
    ent.tokensSavedEst += Math.max(0, tokensSaved)
    stats.byTool[name] = ent
    const eco = ensureEcoTool(name)
    eco[field] = (Number(eco[field]) || 0) + 1
    eco.bytesBefore += bytesBefore
    eco.bytesAfter += bytesAfter
    eco.tokensSavedEst += Math.max(0, tokensSaved)
    recalcEco(name, eco)
  }

  function bumpShadowTool(tool, tokensSaved) {
    const ent = stats.shadowByTool[tool] || { wouldOptimize: 0, tokensSavedEst: 0 }
    ent.wouldOptimize = (Number(ent.wouldOptimize) || 0) + 1
    ent.tokensSavedEst += Math.max(0, tokensSaved)
    stats.shadowByTool[tool] = ent
  }

  // Per-tool skip reasons make the three layers distinguishable after a task:
  // model tool choice (session log), batch admission (batch-calls.jsonl),
  // and compression admission (stats.skipByTool).
  function bumpSkipTool(tool, reason) {
    const name = String(tool || '(unknown)')
    const why = String(reason || 'unknown')
    const entry = stats.skipByTool[name] || {}
    entry[why] = (Number(entry[why]) || 0) + 1
    stats.skipByTool[name] = entry
    const eco = ensureEcoTool(name)
    eco.skipReasons[why] = (Number(eco.skipReasons[why]) || 0) + 1
  }

  function noteHook(tool, outputBytes) {
    const eco = ensureEcoTool(tool)
    eco.hookCalls++
    if (Number(outputBytes) > 0) eco.outputBytesTotal += Number(outputBytes)
    if (stats.toolEcology) stats.toolEcology.hookEncounteredToolCount = Object.keys(stats.toolEcology.byTool || {}).length
  }

  function bumpSeen(tool) {
    const name = String(tool || '(unknown)')
    const ent = stats.byTool[name] || { seen: 0, optimized: 0, deduped: 0, bytesBefore: 0, bytesAfter: 0, tokensSavedEst: 0 }
    ent.seen = (Number(ent.seen) || 0) + 1
    stats.byTool[name] = ent
    const eco = ensureEcoTool(name)
    eco.seen++
  }

  function noteCandidate(tool, bytesBefore, bytesAfter) {
    const eco = ensureEcoTool(tool)
    eco.candidates++
    if (Number(bytesBefore) > 0) eco.candidateBytes += Number(bytesBefore)
    if (Number(bytesAfter) > 0) eco.candidateAfterBytes += Number(bytesAfter)
  }

  function noteReadback(tool, tokensEst, linesReturned) {
    const name = String(tool || 'unknown')
    const tokens = Math.max(0, Number(tokensEst) || 0)
    const lines = Math.max(0, Number(linesReturned) || 0)
    const entry = stats.readbackByTool[name] || { calls: 0, linesReturned: 0, tokensEst: 0 }
    entry.calls++
    entry.linesReturned += lines
    entry.tokensEst += tokens
    stats.readbackByTool[name] = entry
    const eco = ensureEcoTool(name)
    eco.readbackCalls++
    eco.readbackTokensEst += tokens
    recalcEco(name, eco)
  }

  function setToolSchemaStatus(tool, status) {
    if (!status) return
    const eco = ensureEcoTool(tool)
    eco.schemaStatus = String(status)
  }

  /**
   * 0.6.1: record one three-state registry verdict per verify call.
   * Exactly one of registryVerified/Rejected/Unknown is bumped. Reason-level
   * counters are additive diagnostics; they never change the state counter.
   */
  function noteRegistryVerdict(tool, verdict) {
    if (!verdict || typeof verdict !== 'object') return
    const state = String(verdict.state || '')
    if (state === 'verified') stats.registryVerified = (Number(stats.registryVerified) || 0) + 1
    else if (state === 'rejected') stats.registryRejected = (Number(stats.registryRejected) || 0) + 1
    else if (state === 'unknown') stats.registryUnknown = (Number(stats.registryUnknown) || 0) + 1
    const reason = String(verdict.reason || '')
    if (reason === 'scope_visibility_unknown') stats.registryVisibilityUnknown = (Number(stats.registryVisibilityUnknown) || 0) + 1
    else if (reason === 'schema_mismatch') stats.registrySchemaMismatch = (Number(stats.registrySchemaMismatch) || 0) + 1
    else if (reason === 'confirmed_absent') stats.registryConfirmedAbsent = (Number(stats.registryConfirmedAbsent) || 0) + 1
    const eco = ensureEcoTool(tool)
    eco.registryState = state
    eco.registryReason = reason
    if (verdict.definitionSource) eco.registryDefinitionSource = String(verdict.definitionSource)
  }

  function setRegistrySnapshot(summary) {
    if (!summary || typeof summary !== 'object') return
    if (!stats.toolEcology || typeof stats.toolEcology !== 'object') stats.toolEcology = freshEcology(undefined)
    const reg = summary.registry && typeof summary.registry === 'object' ? summary.registry : {}
    stats.toolEcology.registry = {
      ...EMPTY_REGISTRY_SUMMARY,
      ...reg,
      baselineObservedAt: summary.baselineObservedAt || reg.baselineObservedAt || '',
      baselineToolCount: Number(summary.baselineToolCount) || reg.baselineToolCount || 0
    }
    for (const key of ['configuredMissingInHost', 'configuredMissingHints', 'hostPresentNotConfigured', 'schemaChangedTools', 'unknownHostTools']) {
      if (!Array.isArray(stats.toolEcology.registry[key])) stats.toolEcology.registry[key] = []
    }
  }

  async function saveStats() {
    try {
      stats.updatedAt = new Date().toISOString()
      await fs.mkdir(path.dirname(statsFile), { recursive: true })
      const tmp = statsFile + '.' + process.pid + '.tmp'
      const text = JSON.stringify(stats, null, 2)
      await fs.writeFile(tmp, text, 'utf8')
      try { await fs.rename(tmp, statsFile) } catch {
        await fs.writeFile(statsFile, text, 'utf8')
        await fs.unlink(tmp).catch(() => {})
      }
    } catch { /* ignore */ }
  }

  function scheduleSave() {
    if (saveTimer) return
    saveTimer = setTimeout(() => { saveTimer = null; void saveStats() }, 800)
    if (typeof saveTimer.unref === 'function') saveTimer.unref()
  }

  function noteCall(entry) {
    callWriter.note(entry, cfg.callLog !== false)
  }

  function noteBatch(entry) {
    batchWriter.note(entry, cfg.batchLog !== false)
  }

  async function flush() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
    await saveStats()
    await callWriter.flush()
    await batchWriter.flush()
  }

  return {
    stats, bumpTool, bumpShadowTool, bumpSkipTool, noteHook, bumpSeen, noteCandidate,
    noteReadback, setToolSchemaStatus, noteRegistryVerdict, setRegistrySnapshot,
    noteCall, noteBatch, scheduleSave, saveStats, flush
  }
}
