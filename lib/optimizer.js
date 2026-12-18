/**
 * tools/post-execute handler: policy gate, duplicate output collapse,
 * reversible compression, shadow-mode accounting, per-tool overrides,
 * 0.5.0 quality gates, token budgets and strategy-routed transforms.
 * Independent from Cordis wiring.
 */

import crypto from 'node:crypto'
import { utf8Bytes, estimateTokens, flattenPlainText, stableStringify, optimizeBody } from './optimize.js'
import { configForTool } from './config.js'
import {
  compilePreservePatterns, matchesPreservePattern, isToolAllowed, isSensitiveTool,
  isSecretLike, classifyContent
} from './policy.js'
import { routeOutput } from './router.js'
import { validateCandidate } from './quality.js'
import { turnKeyOf, createBudgetTracker } from './budget.js'
import { buildSectionIndex } from './transforms/window.js'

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

function lossLabel(lossiness) {
  if (lossiness === 'lossless') return '无损重编码'
  if (lossiness === 'lossy_normalization') return '有损规范化'
  return '有损截断'
}

function sectionIndexNote(details) {
  if (!details || !Array.isArray(details.sectionIndex) || details.sectionIndex.length === 0) return ''
  const entries = details.sectionIndex.slice(0, 12).map(e => 'L' + e.line + ' ' + String(e.title).slice(0, 48))
  return '\n原文结构索引（行号: 标题）：' + entries.join(' | ')
}

function makeHeader(id, toolName, beforeBytes, bodyBytes, savedTok, pct, lossiness, locator, hint, details, notice) {
  let readback = ''
  if (details && details.omittedStartLine) {
    const start = details.omittedStartLine
    const end = details.omittedEndLine
    const span = Math.max(1, end - start + 1)
    readback = '\n已省略原文 L' + start + '-L' + end + '（' + details.omittedLines + ' 行 / ' + details.omittedChars
      + ' 字符）；回读：从 L' + start + ' 起读取（read offset=' + start + ' limit=' + Math.min(200, span) + '），或用 grep 定位。'
  }
  const noticeNote = notice ? '\n提示：' + notice : ''
  return '[tool-optimizer #' + id + '] ' + toolName + ' 输出已优化（' + lossLabel(lossiness) + '）：'
    + beforeBytes + 'B -> ' + bodyBytes + 'B，约省 ' + savedTok + ' tokens（-' + pct + '%）。完整原文：'
    + locator + (hint ? '（' + hint + '）' : '') + readback + sectionIndexNote(details) + noticeNote + '\n\n'
}

function makeStub(id, agoSec, prevTool, beforeBytes, locator, hint, toolName) {
  return '[tool-optimizer #' + id + '] 重复输出已折叠：与 ' + agoSec + 's 前 ' + prevTool
    + ' 的输出逐字节相同（原 ' + beforeBytes + 'B，已省略避免重复占用上下文）。完整原文：' + locator
    + (hint ? '（' + hint + '）' : '') + '。若需要最新结果，请重新调用 ' + toolName + '。'
}

function makeBudgetStub(id, toolName, beforeBytes, beforeTok, locator, hint, index, reason) {
  const indexNote = index && index.length
    ? '\n索引：' + index.slice(0, 8).map(e => 'L' + e.line + ' ' + String(e.title).slice(0, 36)).join(' | ')
    : ''
  return '[tool-optimizer #' + id + '] ' + toolName + ' 输出超出' + reason + '，已转存为索引（有损截断）：原 '
    + beforeBytes + 'B（约 ' + beforeTok + ' tokens），正文未放入上下文。完整原文：' + locator
    + (hint ? '（' + hint + '）' : '') + indexNote
    + '。需要某段时用 optimizer_expand（offset/limit 或 pattern）按行回读。'
}

export function createPostExecuteHandler(ctx, baseCfg, telemetry, spiller, adapter) {
  const { stats, bumpTool, bumpShadowTool, noteCall } = telemetry
  const skipSet = new Set([...(baseCfg.skipTools || []), 'batch_tools'])
  const preservePatterns = compilePreservePatterns(baseCfg.preservePatterns)
  const seen = new Map()
  const failureBackoff = new Map()
  const budget = createBudgetTracker()
  let seq = 0

  function nextId() {
    seq = (seq + 1) % 1679616
    return 'o' + seq.toString(36) + crypto.randomBytes(2).toString('hex').slice(0, 3)
  }

  function warn(message) {
    try { if (typeof ctx.logger?.warn === 'function') ctx.logger.warn('[tool-optimizer] ' + message) } catch { /* ignore */ }
  }

  async function onPostExecute(exec, result, next) {
    stats.hookCalls = (Number(stats.hookCalls) || 0) + 1
    stats.lastHookAt = Date.now()
    telemetry.scheduleSave()
    const decision = await next()
    const toolName = exec && typeof exec.name === 'string' ? exec.name : ''
    // 0.5.1+ (unreleased): every early return now records a per-tool skip reason.
    function skip(reason, extraReasons) {
      stats[reason] = (Number(stats[reason]) || 0) + 1
      telemetry.bumpSkipTool(toolName, reason)
      if (Array.isArray(extraReasons)) {
        for (const extra of extraReasons) {
          stats[extra] = (Number(stats[extra]) || 0) + 1
          telemetry.bumpSkipTool(toolName, extra)
        }
      }
      return decision
    }
    let outcome = null
    try {
      const content = decision && Object.prototype.hasOwnProperty.call(decision, 'content')
        ? decision.content
        : (result && result.content)
      const observedText = flattenPlainText(content)
      const observedBytes = typeof observedText === 'string' ? utf8Bytes(observedText) : 0
      if (typeof telemetry.noteHook === 'function') telemetry.noteHook(toolName || '(unknown)', observedBytes)
      if (adapter && typeof adapter.statusOf === 'function' && toolName) {
        try { telemetry.setToolSchemaStatus(toolName, adapter.statusOf(toolName, exec).status) } catch { /* ignore */ }
      }
      if (!baseCfg.enabled) return skip('skippedDisabled')
      if (!decision || decision.kind !== 'accept') return skip('skippedDecision')
      if (Object.prototype.hasOwnProperty.call(decision, 'value')) return skip('skippedDecision')
      if (exec && exec.parent !== undefined) return skip('skippedSubcall')
      const isError = Boolean(result && result.isError === true)
      const sessionId = sessionIdOf(exec)
      const sessionKey = sessionId || 'global'
      const now = Date.now()
      if (isError && Number(baseCfg.failureBackoffMs) > 0) {
        failureBackoff.set(sessionKey, now)
        if (failureBackoff.size > 300) {
          for (const key of failureBackoff.keys()) {
            failureBackoff.delete(key)
            if (failureBackoff.size <= 150) break
          }
        }
      }
      if (!toolName || skipSet.has(toolName) || isSensitiveTool(toolName, baseCfg)) return skip('skippedTool')
      const cfg = configForTool(baseCfg, toolName)
      if (cfg.enabled === false) return skip('skippedTool')
      const override = baseCfg.toolOverrides && baseCfg.toolOverrides[toolName]
      if (!isToolAllowed(toolName, baseCfg, override)) return skip('skippedNotAllowed')

      // 0.6.1 three-state registry verification: never grants permission and
      // never bypasses skipTools / sensitive / override / allowlist checks.
      // `exec.definition` is passed as the strongest existence evidence so a
      // tool actually dispatched by the host is verified even when the scoped
      // getAll() view does not list it. `unknown` is NEVER treated as
      // unregistered; it only gets the controlled downgrade the adapter
      // already bounded to allowTools (and never to batch/retry).
      if (adapter && baseCfg.toolRegistryVerify !== false) {
        const verdict = adapter.verify(toolName, exec)
        try {
          if (typeof telemetry.noteRegistryVerdict === 'function') telemetry.noteRegistryVerdict(toolName, verdict)
        } catch { /* telemetry never breaks the call */ }
        // `ok` is false only for `rejected`. For `unknown`, admission requires
        // explicit downgrade eligibility (allowlist-bounded, never batch/retry);
        // otherwise fall through to the original, untouched decision.
        if (!verdict.ok || (verdict.state === 'unknown' && !verdict.downgradeEligible)) {
          return skip(verdict.skipReason || 'skippedUnverifiedTool', verdict.extraSkipReasons)
        }
      }

      // Media/image blocks are passed through untouched: references and metadata survive.
      const contentKind = classifyContent(content)
      if (contentKind === 'media') return skip('skippedNonText', ['skippedMedia'])
      const text = flattenPlainText(content)
      if (text === undefined) return skip('skippedNonText')
      if (text.length === 0) return skip('skippedEmpty')
      if (utf8Bytes(text) > cfg.maxSpillBytes) return skip('skippedTooLarge')
      if (isError && cfg.optimizeErrorResults !== true) return skip('skippedErrorResult')
      const minChars = isError ? cfg.errorMinChars : cfg.minChars
      if (text.length < minChars) return skip('belowMinChars')
      if (!isError && Number(cfg.failureBackoffMs) > 0) {
        const lastErrorAt = failureBackoff.get(sessionKey)
        if (lastErrorAt && now - lastErrorAt < cfg.failureBackoffMs) return skip('skippedFailureBackoff')
      }
      stats.seen++
      if (typeof telemetry.bumpSeen === 'function') telemetry.bumpSeen(toolName)

      const preserveHit = matchesPreservePattern(text, preservePatterns)
      if (preserveHit) return skip('skippedPolicy')
      if (isSecretLike(text)) return skip('skippedPolicy')

      // ---- 0.5.0: explicit output-type routing (uncertain -> do not compress) ----
      const route = routeOutput(text, cfg)
      if (route.mode === 'strict') {
        const uncertain = String(route.reason).startsWith('uncertain')
        return skip('skippedPolicy', uncertain ? ['skippedUncertain'] : undefined)
      }
      const strictTool = baseCfg.strictMode === true
        || (Array.isArray(baseCfg.strictTools) && baseCfg.strictTools.includes(toolName))
        || (override && override.strict === true)

      const beforeBytes = utf8Bytes(text)
      const beforeTok = estimateTokens(text)
      const turnKey = turnKeyOf(exec, sessionId)
      const repeatAfter = Number(cfg.repeatToolWarnAfter) || 0
      let repeatNote = ''
      if (repeatAfter > 0) {
        const calls = budget.noteToolCall(sessionKey, toolName)
        if (calls >= repeatAfter) {
          repeatNote = '本会话已调用 ' + toolName + ' ' + calls + ' 次，确认是否可以合并或复用已有结果'
          stats.repeatToolNotices++
        }
      }

      // ---- arm 1: duplicate output collapse (non-error, non-strict only) ----
      if (cfg.dedupe && !strictTool && !isError && cfg.dedupeTtlMs > 0 && text.length >= Math.max(500, cfg.minSavingChars * 2)) {
        const argsKey = stableStringify(exec.arguments === undefined ? null : exec.arguments)
        const fingerprint = sha256((sessionId || 'no-session') + '\u0000' + toolName + '\u0000' + argsKey + '\u0000' + text)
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
                stats.tokensBeforeEst += beforeTok
                stats.tokensAfterEst += afterTok
                stats.tokensSavedEst += beforeTok - afterTok
                bumpTool(toolName, 'deduped', beforeBytes, afterBytes, beforeTok - afterTok)
                budget.addTurnTokens(turnKey, afterTok)
                telemetry.scheduleSave()
                noteCall({
                  ts: now, tool: toolName, action: 'deduped', bytesBefore: beforeBytes, bytesAfter: afterBytes,
                  tokensBefore: beforeTok, tokensAfter: afterTok, tokensSaved: beforeTok - afterTok
                })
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

      // ---- arm 2: strategy-routed reversible compression ----
      const cand = optimizeBody(text, cfg, toolName)
      if (!cand) return skip('noCandidate')
      if (typeof telemetry.noteCandidate === 'function') telemetry.noteCandidate(toolName, beforeBytes, utf8Bytes(cand.body))
      // strict mode / strictTools: never accept a lossy rewrite
      if (strictTool && cand.lossiness !== 'lossless') return skip('strictSkipped')
      // 0.5.0 quality gate: validate before anything replaces the result
      if (cfg.qualityProtect !== false) {
        const verdict = validateCandidate(text, cand, cfg, route)
        if (!verdict.ok) return skip('qualityRejected')
      }

      const approxAfterBytes = utf8Bytes(cand.body) + 280
      if (approxAfterBytes > beforeBytes * cfg.keepRatioMax) return skip('ratioRejected')
      if (beforeBytes - approxAfterBytes < cfg.minSavingChars) return skip('minSavingRejected')
      if (estimateTokens(cand.body) + 90 >= beforeTok) return skip('tokenRejected')

      const pct = Math.max(1, Math.min(99, Math.round((1 - cand.body.length / text.length) * 100)))
      if (cfg.shadowMode) {
        const probe = makeHeader(nextId(), toolName, beforeBytes, utf8Bytes(cand.body),
          Math.max(1, beforeTok - estimateTokens(cand.body) - 90), pct, cand.lossiness,
          'X'.repeat(120), 'Use read with offset/limit, or grep on this path.', cand.details)
        const probeText = probe + cand.body
        const probeBytes = utf8Bytes(probeText)
        const probeTok = estimateTokens(probeText)
        if (probeBytes <= beforeBytes * cfg.keepRatioMax && beforeBytes - probeBytes >= cfg.minSavingChars && probeTok < beforeTok) {
          stats.shadowOptimized++
          stats.shadowTokensSavedEst += beforeTok - probeTok
          stats.lastActionAt = Date.now()
          bumpShadowTool(toolName, beforeTok - probeTok)
          telemetry.scheduleSave()
          noteCall({ ts: Date.now(), tool: toolName, action: 'shadow-optimize', kind: cand.kind, lossiness: cand.lossiness, bytesBefore: beforeBytes, tokensSaved: beforeTok - probeTok })
        }
        return decision
      }

      const id = nextId()
      const ref = await spiller.spillOriginal(text, exec, toolName, sessionId, id)
      if (!ref) return skip('spillFailed')

      const header = makeHeader(id, toolName, beforeBytes, utf8Bytes(cand.body),
        Math.max(1, beforeTok - estimateTokens(cand.body) - 90), pct, cand.lossiness, ref.locator, ref.hint, cand.details, repeatNote)
      const finalText = header + cand.body
      const afterBytes = utf8Bytes(finalText)
      const afterTok = estimateTokens(finalText)
      if (afterBytes > beforeBytes * cfg.keepRatioMax) return skip('finalRatioRejected')
      if (beforeBytes - afterBytes < cfg.minSavingChars) return skip('finalMinSavingRejected')
      if (afterTok >= beforeTok) return skip('finalTokenRejected')

      // ---- 0.5.0: result / turn token budgets ----
      const maxResultTokens = Number(cfg.maxResultTokens) || 0
      const turnCap = Number(cfg.maxTurnOutputTokens) || 0
      const overResult = maxResultTokens > 0 && afterTok > maxResultTokens
      const overTurn = turnCap > 0 && (budget.getTurnTokens(turnKey) + afterTok) > turnCap
      let finalTextOut = finalText
      let afterBytesOut = afterBytes
      let afterTokOut = afterTok
      let lossinessOut = cand.lossiness
      let action = 'optimized'
      if (overResult || overTurn) {
        const index = cfg.sectionIndex !== false ? buildSectionIndex(text.split('\n'), 12) : []
        const reason = overResult
          ? ('单次结果 Token 上限（' + maxResultTokens + '）')
          : ('本轮工具输出预算（' + turnCap + '）')
        const stubText = makeBudgetStub(id, toolName, beforeBytes, beforeTok, ref.locator, ref.hint, index, reason)
        const stubBytes = utf8Bytes(stubText)
        const stubTok = estimateTokens(stubText)
        if (stubBytes > beforeBytes * cfg.keepRatioMax || beforeBytes - stubBytes < cfg.minSavingChars || stubTok >= beforeTok) {
          return skip('budgetCapRejected')
        }
        finalTextOut = stubText
        afterBytesOut = stubBytes
        afterTokOut = stubTok
        lossinessOut = 'lossy_truncation'
        action = 'budget-stub'
        stats.budgetStubbed++
      }

      stats.optimized++
      if (lossinessOut === 'lossless') stats.losslessRewrites++
      else if (lossinessOut === 'lossy_normalization') stats.lossyNormalized++
      else stats.lossyTruncated++
      stats.lastActionAt = Date.now()
      stats.bytesBefore += beforeBytes
      stats.bytesAfter += afterBytesOut
      stats.tokensBeforeEst += beforeTok
      stats.tokensAfterEst += afterTokOut
      stats.tokensSavedEst += beforeTok - afterTokOut
      bumpTool(toolName, 'optimized', beforeBytes, afterBytesOut, beforeTok - afterTokOut)
      budget.addTurnTokens(turnKey, afterTokOut)
      telemetry.scheduleSave()
      noteCall({
        ts: Date.now(), tool: toolName, action, kind: cand.kind, lossiness: lossinessOut,
        strategy: cand.strategy, bytesBefore: beforeBytes, bytesAfter: afterBytesOut,
        tokensBefore: beforeTok, tokensAfter: afterTokOut, tokensSaved: beforeTok - afterTokOut,
        ...(action === 'budget-stub' ? { stub: true } : {})
      })
      outcome = { ...decision, kind: 'accept', content: [{ type: 'text', text: finalTextOut }] }
      try {
        if (typeof ctx.logger?.info === 'function') {
          ctx.logger.info('[tool-optimizer] ' + toolName + ' ' + (action === 'budget-stub' ? 'budget-stub' : cand.kind) + ': ' + beforeBytes + 'B -> ' + afterBytesOut + 'B')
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
