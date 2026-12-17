/**
 * Stats persistence + metadata-only JSONL logs (calls and batch audits).
 * No host imports; all failures are swallowed (telemetry must never break a tool call).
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
  'batchRetryPolicyDenied', 'spillFailed', 'finalRatioRejected', 'finalMinSavingRejected', 'finalTokenRejected'
]

export function freshStats(previous) {
  const nowIso = new Date().toISOString()
  const base = {
    version: 3,
    since: nowIso,
    updatedAt: nowIso,
    shadowByTool: {},
    byTool: {},
    skipByTool: {},
    schemaByTool: {}
  }
  for (const key of NUMERIC_STATS) base[key] = 0
  if (previous && typeof previous === 'object' && (previous.version === 1 || previous.version === 2 || previous.version === 3)) {
    base.since = previous.since || base.since
    base.updatedAt = previous.updatedAt || base.updatedAt
    for (const key of NUMERIC_STATS) base[key] = Number(previous[key]) || 0
    base.shadowByTool = previous.shadowByTool && typeof previous.shadowByTool === 'object' ? previous.shadowByTool : {}
    base.byTool = previous.byTool && typeof previous.byTool === 'object' ? previous.byTool : {}
    base.skipByTool = previous.skipByTool && typeof previous.skipByTool === 'object' ? previous.skipByTool : {}
    base.schemaByTool = previous.schemaByTool && typeof previous.schemaByTool === 'object' ? previous.schemaByTool : {}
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

  function bumpTool(tool, field, bytesBefore, bytesAfter, tokensSaved) {
    const ent = stats.byTool[tool] || { seen: 0, optimized: 0, deduped: 0, bytesBefore: 0, bytesAfter: 0, tokensSavedEst: 0 }
    ent[field] = (Number(ent[field]) || 0) + 1
    ent.bytesBefore += bytesBefore
    ent.bytesAfter += bytesAfter
    ent.tokensSavedEst += Math.max(0, tokensSaved)
    stats.byTool[tool] = ent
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

  return { stats, bumpTool, bumpShadowTool, bumpSkipTool, noteCall, noteBatch, scheduleSave, saveStats, flush }
}
