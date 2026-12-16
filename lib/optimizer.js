/**
 * tools/post-execute handler: dedupe identical outputs, reversible compression,
 * shadow-mode accounting, per-tool overrides. Independent from Cordis wiring.
 */

import crypto from 'node:crypto'
import { utf8Bytes, estimateTokens, flattenPlainText, stableStringify, optimizeBody } from './optimize.js'
import { configForTool } from './config.js'

function sessionIdOf(exec) {
  try {
    const id = exec && exec.agent && exec.agent.session && exec.agent.session.header && exec.agent.session.header.id
    if (typeof id === 'string' && id.length > 0) return id
  } catch { /* ignore */ }
  if (exec && typeof exec.sessionId === 'string' && exec.sessionId.length > 0) return exec.sessionId
  return undefined
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

function makeHeader(id, toolName, beforeBytes, bodyBytes, savedTok, pct, lossless, locator, hint) {
  const label = lossless ? '无损重编码' : '结构保留'
  return '[tool-optimizer #' + id + '] ' + toolName + ' 输出已优化（' + label + '）：'
    + beforeBytes + 'B -> ' + bodyBytes + 'B，约省 ' + savedTok + ' tokens（-' + pct + '%）。完整原文：'
    + locator + (hint ? '（' + hint + '）' : '') + '\n\n'
}

function makeStub(id, agoSec, prevTool, beforeBytes, locator, hint, toolName) {
  return '[tool-optimizer #' + id + '] 重复输出已折叠：与 ' + agoSec + 's 前 ' + prevTool
    + ' 的输出逐字节相同（原 ' + beforeBytes + 'B，已省略避免重复占用上下文）。完整原文：' + locator
    + (hint ? '（' + hint + '）' : '') + '。若需要最新结果，请重新调用 ' + toolName + '。'
}

export function createPostExecuteHandler(ctx, baseCfg, telemetry, spiller) {
  const { stats, bumpTool, bumpShadowTool, noteCall } = telemetry
  const skipSet = new Set(baseCfg.skipTools)
  const seen = new Map()
  let seq = 0

  function nextId() {
    seq = (seq + 1) % 1679616
    return 'o' + seq.toString(36) + crypto.randomBytes(2).toString('hex').slice(0, 3)
  }

  function warn(message) {
    try { if (typeof ctx.logger?.warn === 'function') ctx.logger.warn('[tool-optimizer] ' + message) } catch { /* ignore */ }
  }

  async function onPostExecute(exec, result, next) {
    // Record every invocation before awaiting next() so stats.json proves the
    // hook is alive even when no tool result is eligible for optimization.
    stats.hookCalls = (Number(stats.hookCalls) || 0) + 1
    stats.lastHookAt = Date.now()
    telemetry.scheduleSave()
    const decision = await next()
    let outcome = null
    try {
      if (!baseCfg.enabled) { stats.skippedDisabled++; return decision }
      if (!decision || decision.kind !== 'accept') { stats.skippedDecision++; return decision }
      if (Object.prototype.hasOwnProperty.call(decision, 'value')) { stats.skippedDecision++; return decision }
      if (exec && exec.parent !== undefined) { stats.skippedSubcall++; return decision }
      const toolName = exec && typeof exec.name === 'string' ? exec.name : ''
      if (!toolName || skipSet.has(toolName)) { stats.skippedTool++; return decision }
      const cfg = configForTool(baseCfg, toolName)
      if (cfg.enabled === false) { stats.skippedTool++; return decision }

      const content = decision.content !== undefined ? decision.content : result && result.content
      const text = flattenPlainText(content)
      if (text === undefined) { stats.skippedNonText++; return decision }
      if (text.length === 0) { stats.skippedEmpty++; return decision }
      if (text.length > cfg.maxSpillBytes) { stats.skippedTooLarge++; return decision }
      const isError = Boolean(result && result.isError === true)
      const minChars = isError ? cfg.errorMinChars : cfg.minChars
      if (text.length < minChars) { stats.belowMinChars++; return decision }
      stats.seen++

      const sessionId = sessionIdOf(exec)
      const beforeBytes = utf8Bytes(text)
      const beforeTok = estimateTokens(text)

      // ---- arm 1: duplicate output collapse (non-error only) ----
      if (cfg.dedupe && !isError && cfg.dedupeTtlMs > 0 && text.length >= Math.max(500, cfg.minSavingChars * 2)) {
        const argsKey = stableStringify(exec.arguments === undefined ? null : exec.arguments)
        const fingerprint = sha256((sessionId || 'no-session') + '\u0000' + toolName + '\u0000' + argsKey + '\u0000' + text)
        const now = Date.now()
        const prev = seen.get(fingerprint)
        if (prev && now - prev.ts <= cfg.dedupeTtlMs) {
          const ago = Math.max(1, Math.round((now - prev.ts) / 1000))
          if (cfg.shadowMode) {
            const probe = makeStub(nextId(), ago, prev.tool, beforeBytes, 'X'.repeat(120), 'Use read with offset/limit, or grep on this path.', toolName)
            const probeBytes = utf8Bytes(probe)
            const probeTok = estimateTokens(probe)
            if (probeBytes <= beforeBytes - cfg.minSavingChars && probeTok < beforeTok) {
              prev.ts = now
              stats.shadowDeduped++
              stats.shadowTokensSavedEst += beforeTok - probeTok
              stats.lastActionAt = now
              bumpShadowTool(toolName, beforeTok - probeTok)
              telemetry.scheduleSave()
              noteCall({ ts: now, tool: toolName, action: 'shadow-dedupe', bytesBefore: beforeBytes, tokensSaved: beforeTok - probeTok })
              return decision
            }
          } else {
            const id = nextId()
            const ref = await spiller.spillOriginal(text, exec, toolName, sessionId, id)
            if (ref) {
              const stub = makeStub(id, ago, prev.tool, beforeBytes, ref.locator, ref.hint, toolName)
              const afterBytes = utf8Bytes(stub)
              const afterTok = estimateTokens(stub)
              if (afterBytes <= beforeBytes - cfg.minSavingChars && afterTok < beforeTok) {
                prev.ts = now
                stats.deduped++
                stats.lastActionAt = now
                stats.bytesBefore += beforeBytes
                stats.bytesAfter += afterBytes
                stats.tokensSavedEst += beforeTok - afterTok
                bumpTool(toolName, 'deduped', beforeBytes, afterBytes, beforeTok - afterTok)
                telemetry.scheduleSave()
                noteCall({ ts: now, tool: toolName, action: 'deduped', bytesBefore: beforeBytes, bytesAfter: afterBytes, tokensSaved: beforeTok - afterTok })
                return { ...decision, kind: 'accept', content: [{ type: 'text', text: stub }] }
              }
            }
          }
        } else {
          seen.set(fingerprint, { ts: now, tool: toolName })
          if (seen.size > 800) {
            for (const key of seen.keys()) {
              seen.delete(key)
              if (seen.size <= 400) break
            }
          }
        }
      }

      // ---- arm 2: reversible compression ----
      const cand = optimizeBody(text, cfg)
      if (!cand) { stats.noCandidate++; return decision }

      const approxAfterBytes = utf8Bytes(cand.body) + 280
      if (approxAfterBytes > beforeBytes * cfg.keepRatioMax) { stats.ratioRejected++; return decision }
      if (beforeBytes - approxAfterBytes < cfg.minSavingChars) { stats.minSavingRejected++; return decision }
      if (estimateTokens(cand.body) + 90 >= beforeTok) { stats.tokenRejected++; return decision }

      const pct = Math.max(1, Math.min(99, Math.round((1 - cand.body.length / text.length) * 100)))
      if (cfg.shadowMode) {
        const probe = makeHeader(nextId(), toolName, beforeBytes, utf8Bytes(cand.body),
          Math.max(1, beforeTok - estimateTokens(cand.body) - 90), pct, cand.lossless,
          'X'.repeat(120), 'Use read with offset/limit, or grep on this path.')
        const probeText = probe + cand.body
        const probeBytes = utf8Bytes(probeText)
        const probeTok = estimateTokens(probeText)
        if (probeBytes <= beforeBytes * cfg.keepRatioMax && beforeBytes - probeBytes >= cfg.minSavingChars && probeTok < beforeTok) {
          stats.shadowOptimized++
          stats.shadowTokensSavedEst += beforeTok - probeTok
          stats.lastActionAt = Date.now()
          bumpShadowTool(toolName, beforeTok - probeTok)
          telemetry.scheduleSave()
          noteCall({ ts: Date.now(), tool: toolName, action: 'shadow-optimize', kind: cand.kind, bytesBefore: beforeBytes, tokensSaved: beforeTok - probeTok })
        }
        return decision
      }

      const id = nextId()
      const ref = await spiller.spillOriginal(text, exec, toolName, sessionId, id)
      if (!ref) return decision

      const header = makeHeader(id, toolName, beforeBytes, utf8Bytes(cand.body),
        Math.max(1, beforeTok - estimateTokens(cand.body) - 90), pct, cand.lossless, ref.locator, ref.hint)
      const finalText = header + cand.body
      const afterBytes = utf8Bytes(finalText)
      const afterTok = estimateTokens(finalText)
      if (afterBytes > beforeBytes * cfg.keepRatioMax) return decision
      if (beforeBytes - afterBytes < cfg.minSavingChars) return decision
      if (afterTok >= beforeTok) return decision

      stats.optimized++
      stats.lastActionAt = Date.now()
      stats.bytesBefore += beforeBytes
      stats.bytesAfter += afterBytes
      stats.tokensSavedEst += beforeTok - afterTok
      bumpTool(toolName, 'optimized', beforeBytes, afterBytes, beforeTok - afterTok)
      telemetry.scheduleSave()
      noteCall({ ts: Date.now(), tool: toolName, action: 'optimized', kind: cand.kind, bytesBefore: beforeBytes, bytesAfter: afterBytes, tokensSaved: beforeTok - afterTok })
      outcome = { ...decision, kind: 'accept', content: [{ type: 'text', text: finalText }] }
      try {
        if (typeof ctx.logger?.info === 'function') {
          ctx.logger.info('[tool-optimizer] ' + toolName + ' ' + cand.kind + ': ' + beforeBytes + 'B -> ' + afterBytes + 'B')
        }
      } catch { /* ignore */ }
      return outcome
    } catch (error) {
      warn('skipped: ' + (error && error.message ? error.message : String(error)))
      return decision
    }
  }

  return { onPostExecute }
}
