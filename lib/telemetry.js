/**
 * Stats persistence + optional per-call JSONL audit log.
 * No host imports; all failures are swallowed (telemetry must never break a tool call).
 */

import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'

export function freshStats(previous) {
  if (previous && previous.version === 1 && typeof previous === 'object') {
    return {
      version: 1,
      since: previous.since || new Date().toISOString(),
      updatedAt: previous.updatedAt || new Date().toISOString(),
      hookCalls: Number(previous.hookCalls) || 0,
      lastHookAt: Number(previous.lastHookAt) || 0,
      lastActionAt: Number(previous.lastActionAt) || 0,
      loads: Number(previous.loads) || 0,
      lastLoadAt: Number(previous.lastLoadAt) || 0,
      seen: Number(previous.seen) || 0,
      optimized: Number(previous.optimized) || 0,
      deduped: Number(previous.deduped) || 0,
      skippedDisabled: Number(previous.skippedDisabled) || 0,
      skippedDecision: Number(previous.skippedDecision) || 0,
      skippedSubcall: Number(previous.skippedSubcall) || 0,
      skippedTool: Number(previous.skippedTool) || 0,
      skippedNonText: Number(previous.skippedNonText) || 0,
      skippedEmpty: Number(previous.skippedEmpty) || 0,
      skippedTooLarge: Number(previous.skippedTooLarge) || 0,
      belowMinChars: Number(previous.belowMinChars) || 0,
      noCandidate: Number(previous.noCandidate) || 0,
      ratioRejected: Number(previous.ratioRejected) || 0,
      minSavingRejected: Number(previous.minSavingRejected) || 0,
      tokenRejected: Number(previous.tokenRejected) || 0,
      bytesBefore: Number(previous.bytesBefore) || 0,
      bytesAfter: Number(previous.bytesAfter) || 0,
      tokensSavedEst: Number(previous.tokensSavedEst) || 0,
      shadowOptimized: Number(previous.shadowOptimized) || 0,
      shadowDeduped: Number(previous.shadowDeduped) || 0,
      shadowTokensSavedEst: Number(previous.shadowTokensSavedEst) || 0,
      batchToolCalls: Number(previous.batchToolCalls) || 0,
      batchExecutedCalls: Number(previous.batchExecutedCalls) || 0,
      batchRejectedCalls: Number(previous.batchRejectedCalls) || 0,
      shadowByTool: previous.shadowByTool && typeof previous.shadowByTool === 'object' ? previous.shadowByTool : {},
      byTool: previous.byTool && typeof previous.byTool === 'object' ? previous.byTool : {}
    }
  }
  return {
    version: 1,
    since: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    hookCalls: 0,
    lastHookAt: 0,
    lastActionAt: 0,
    loads: 0,
    lastLoadAt: 0,
    seen: 0,
    optimized: 0,
    deduped: 0,
    skippedDisabled: 0,
    skippedDecision: 0,
    skippedSubcall: 0,
    skippedTool: 0,
    skippedNonText: 0,
    skippedEmpty: 0,
    skippedTooLarge: 0,
    belowMinChars: 0,
    noCandidate: 0,
    ratioRejected: 0,
    minSavingRejected: 0,
    tokenRejected: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    tokensSavedEst: 0,
    shadowOptimized: 0,
    shadowDeduped: 0,
    shadowTokensSavedEst: 0,
    batchToolCalls: 0,
    batchExecutedCalls: 0,
    batchRejectedCalls: 0,
    shadowByTool: {},
    byTool: {}
  }
}

export function createTelemetry(cfg) {
  const statsFile = cfg.statsFile
  const callLogFile = cfg.callLogFile || path.join(path.dirname(statsFile), 'calls.jsonl')
  let stats
  try {
    stats = freshStats(JSON.parse(fsSync.readFileSync(statsFile, 'utf8')))
  } catch {
    stats = freshStats(undefined)
  }
  let logBytes = -1
  let saveTimer = null
  let appendQueue = Promise.resolve()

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
    if (!cfg.callLog) return
    try {
      const line = JSON.stringify(entry) + '\n'
      const buf = Buffer.byteLength(line, 'utf8')
      appendQueue = appendQueue.then(async () => {
        await fs.mkdir(path.dirname(callLogFile), { recursive: true })
        if (logBytes < 0) {
          try { logBytes = (await fs.stat(callLogFile)).size } catch { logBytes = 0 }
        }
        if (logBytes > 0 && logBytes + buf > cfg.callLogMaxBytes) {
          const old = callLogFile + '.1'
          await fs.unlink(old).catch(() => {})
          await fs.rename(callLogFile, old).catch(() => {})
          logBytes = 0
        }
        await fs.appendFile(callLogFile, line, 'utf8')
        logBytes += buf
      }).catch(() => {})
    } catch { /* ignore */ }
  }

  async function flush() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
    await saveStats()
    await appendQueue.catch(() => {})
  }

  return { stats, bumpTool, bumpShadowTool, noteCall, scheduleSave, saveStats, flush }
}
