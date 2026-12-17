/**
 * Builder for the optional `batch_tools` tool definition.
 * Self-contained (local modules only, no host imports): emits a plain
 * ToolDefinition object with a raw JSON Schema so the host registry can
 * register it directly.
 *
 * Safety contract:
 * - Default allowlist is read-only-ish tools; side-effecting/multi-purpose
 *   tools (ops_bash, write, edit, send_message, ...) are rejected unless the
 *   user explicitly adds them to batchAllowedTools (or '*') in config.
 * - The host executes each inner call through its normal pipeline (approval,
 *   guard, cancellation, post-execute). This plugin does not merge approvals.
 * - Precheck rejection executes nothing. Partial failures from the host are
 *   surfaced per sub-call; committed results are recovered when the host
 *   throws a batch execution error carrying partial results/contexts.
 * - Metadata-only batch audit records are emitted via an optional noteBatch
 *   dependency; they never contain tool output content.
 *
 * 0.5.0 task scheduling:
 * - Optional per-call `dependsOn` (1-based indices). Calls are executed in
 *   topological waves; within a wave the host scheduler runs concurrency-safe
 *   tools in parallel and exclusive tools as barriers. Cycles reject precheck.
 * - Duplicate (tool + canonical arguments) calls execute once; later copies
 *   reference the first result.
 * - Failed read-only calls can be retried independently (batchMaxRetries,
 *   default 0 = off). Side-effecting calls are never auto-retried unless
 *   batchRetrySideEffects is explicitly enabled.
 * - A call whose dependency failed/missing is skipped without execution.
 * - Batch audit/stats include wave/retry/duplicate counts, saved round trips
 *   and output size estimates (metadata only, never content).
 */

import { DEFAULT_BATCH_ALLOWED_TOOLS } from './config.js'
import { estimateTokens } from './tokens.js'

export const BATCH_TOOL_NAME = 'batch_tools'

export const BATCH_DEFAULTS = {
  batchTool: true,
  batchMaxCalls: 8,
  batchBlockedTools: [BATCH_TOOL_NAME, 'ask_user_question', 'present', 'send_message', 'read_image', 'screenshot'],
  batchAllowedTools: DEFAULT_BATCH_ALLOWED_TOOLS.slice()
}

function shortError(error) {
  const msg = error && error.message ? error.message : String(error || 'unknown error')
  return msg.length > 300 ? msg.slice(0, 300) + '...' : msg
}

function recoverBatchResult(error) {
  let cur = error
  for (let depth = 0; depth < 3 && cur && typeof cur === 'object'; depth++) {
    const resultCandidates = [
      cur.results, cur.partialResults, cur.committedResults, cur.settledResults, cur.outcomes, cur.committed,
      cur.result && cur.result.results, cur.batchResult && cur.batchResult.results, cur.data && cur.data.results
    ]
    const results = resultCandidates.find(Array.isArray)
    const contextCandidates = [
      cur.additionalContexts, cur.contexts,
      cur.result && cur.result.additionalContexts,
      cur.batchResult && cur.batchResult.additionalContexts,
      cur.data && cur.data.additionalContexts
    ]
    const contexts = contextCandidates.find(Array.isArray)
    const concludedFlags = [
      cur.concluded, cur.result && cur.result.concluded, cur.batchResult && cur.batchResult.concluded
    ]
    const concluded = concludedFlags.find(v => typeof v === 'boolean')
    if (results || contexts) {
      return {
        results: results || [],
        additionalContexts: contexts || [],
        concluded: concluded === true,
        recoveredFromError: true
      }
    }
    cur = cur.cause
  }
  return null
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    try { return JSON.stringify(value) ?? 'null' } catch { return String(value) }
  }
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}'
}

function canonicalArgs(rawArgs) {
  try { return stableStringify(JSON.parse(rawArgs)) } catch { return rawArgs }
}

/**
 * @param {object} cfg normalized-ish plugin config
 * @param {object} ctx cordis context (needs ctx.tools.execute at call time)
 * @param {Function} [track] optional metric callback (field, delta?)
 * @param {object} [deps] optional dependencies: { noteBatch(entry) }
 */
export function createBatchToolDefinition(cfg, ctx, track, deps) {
  const maxCalls = Math.max(1, Math.min(16, Number(cfg.batchMaxCalls) || BATCH_DEFAULTS.batchMaxCalls))
  const blocked = new Set((Array.isArray(cfg.batchBlockedTools) ? cfg.batchBlockedTools : BATCH_DEFAULTS.batchBlockedTools).map(String))
  blocked.add(BATCH_TOOL_NAME)
  const allowRaw = Array.isArray(cfg.batchAllowedTools) && cfg.batchAllowedTools.length > 0
    ? cfg.batchAllowedTools.map(String)
    : BATCH_DEFAULTS.batchAllowedTools.slice()
  const allowAll = allowRaw.includes('*')
  const allowList = new Set(allowRaw.filter(x => x !== '*'))
  const noteBatch = deps && typeof deps.noteBatch === 'function' ? deps.noteBatch : null
  const scheduling = cfg.batchScheduling !== false
  const dedupe = cfg.batchDedupe !== false
  const maxRetries = Math.max(0, Math.min(3, Number(cfg.batchMaxRetries) || 0))
  const retrySideEffects = cfg.batchRetrySideEffects === true
  // 0.5.1+ (unreleased): retry eligibility comes from an explicit, configurable
  // read-only set instead of the hardcoded DEFAULT_BATCH_ALLOWED_TOOLS. A custom
  // tool added to batchAllowedTools can now be granted retries by also listing
  // it here; granting batch access alone deliberately does not grant retries.
  const retryTools = Array.isArray(cfg.batchRetryTools)
    ? cfg.batchRetryTools.map(String)
    : DEFAULT_BATCH_ALLOWED_TOOLS.slice()
  const retrySet = new Set(retryTools)
  const maxParallel = Math.max(0, Math.min(16, Number(cfg.batchMaxParallel) || 0))

  function bump(field, delta) {
    if (typeof track === 'function') track(field, delta === undefined ? 1 : delta)
  }
  function audit(entry) {
    if (!noteBatch) return
    try { noteBatch(entry) } catch { /* audit must never break execution */ }
  }
  function retryBudget(itemRetries) {
    return itemRetries === undefined ? maxRetries : Math.max(0, Math.min(3, Number(itemRetries) || 0))
  }
  function retryAllowed(toolName, itemRetries) {
    const budget = retryBudget(itemRetries)
    if (budget <= 0) return 0
    if (retrySideEffects) return budget
    return retrySet.has(toolName) ? budget : 0
  }

  const allowedNames = allowAll ? [] : Array.from(allowList).filter(name => !blocked.has(name))
  const allowText = allowAll ? 'all non-blocked tools' : allowedNames.join(', ')

  // 0.5.1: guidance examples must be DERIVED from the actual allowlist.
  // Previously the description/guidance hardcoded "several ops_bash checks" even
  // when ops_bash was NOT batchable by default — the prompt advertised a call the
  // precheck would reject. Now examples only name tools that are actually allowed.
  const permitted = name => allowAll || allowList.has(name)
  const pickExamples = candidates => candidates.filter(permitted)
  // Use only real current host names. Legacy ops_* names are never auto-mapped
  // or advertised; shell (pwsh) appears only when explicitly batchable.
  const shellExample = permitted('pwsh')
  const readExamples = pickExamples(['glob', 'grep'])
  const webExamples = pickExamples(['web_fetch', 'web_search'])
  const exampleParts = []
  if (shellExample) exampleParts.push('several pwsh checks')
  if (readExamples.length) exampleParts.push(readExamples.join('/') + ' searches')
  if (webExamples.length) exampleParts.push(webExamples.join('/') + ' lookups')
  const exampleText = exampleParts.length ? ' (e.g. ' + exampleParts.join(', ') + ')' : ''

  let description = 'PREFER THIS over separate calls whenever you need 2+ independent tool calls in one step (max ' + maxCalls + ' per batch): '
    + 'put the independent calls together' + exampleText + ' to save model round-trips. '
    + 'Only batch calls that do not depend on each other; never batch dependent steps (edit then test), interactive tools, or commands one shell call can combine. '
    + 'Each call still goes through the host approval/guard pipeline. Batchable allowlist: ' + allowText + '.'
  description += ' If a call truly needs an earlier call\'s result, add dependsOn:[1-based indices]; calls without dependsOn run in the same wave and the host runs concurrency-safe tools in parallel. Duplicate (tool+arguments) calls execute once.'
  if (cfg.batchWorkflowGuidance !== false) {
    description += ' For multi-step work, keep a short checklist and batch independent items per round; after results, verify each checklist item and continue.'
  }
  const guidanceText = cfg.batchWorkflowGuidance === false ? '' : (
    'Batch workflow (dsh-tool-optimizer): for multi-step work, first write a short checklist of concrete operations (use todo_write when available), '
    + 'then in each round send ALL independent pending operations together in ONE batch_tools call (2-' + maxCalls + ' calls' + exampleText + '). '
    + 'Never batch dependent steps (edit then test) or interactive tools; after each batch returns, verify every checklist item against the OK / ERROR / missing result of its sub-call, update the checklist, then continue with the next batch. '
    + 'Only when a call truly needs an earlier call\'s result in the same batch, add dependsOn:[1-based indices]; otherwise omit it so independent calls can run in parallel; duplicate calls are executed once. '
    + 'Batchable allowlist: ' + allowText + '.'
  ).trim()

  return {
    name: BATCH_TOOL_NAME,
    description,
    ...(guidanceText ? {
      // DSH renders this as a system prompt section while batch_tools is callable
      // (section order TOOL_WORKFLOW), so the checklist/batch workflow is not
      // left to the short tool description alone.
      guidance: { section: 'tool:batch_tools', order: 'TOOL_WORKFLOW', text: guidanceText }
    } : {}),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        calls: {
          type: 'array',
          description: 'Independent calls in order: [{tool, arguments, dependsOn?}]',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              tool: { type: 'string', description: 'Tool name' },
              arguments: { type: 'object', additionalProperties: true, description: 'Tool arguments object' },
              dependsOn: {
                type: 'array',
                items: { type: 'integer', minimum: 1 },
                description: '1-based indices of earlier calls whose results this call needs; omit for independent calls'
              },
              retries: { type: 'integer', minimum: 0, maximum: 3, description: 'Optional per-call retry override for failed read-only calls' }
            },
            required: ['tool', 'arguments']
          }
        }
      },
      required: ['calls']
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }]
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const input = args && Array.isArray(args.calls) ? args.calls : []
      const execSafe = exec && typeof exec === 'object' ? exec : {}
      const batchId = 'b:' + String(execSafe.callId || 'call') + ':' + Date.now().toString(36)
      const startedAt = Date.now()

      if (input.length === 0) {
        bump('batchRejectedCalls')
        audit({ ts: Date.now(), batchId, tool: BATCH_TOOL_NAME, status: 'rejected_precheck', reason: 'empty_calls', total: 0, startedAt, endedAt: Date.now(), calls: [] })
        return 'batch_tools rejected: calls is empty. Provide [{tool, arguments}, ...].'
      }
      if (input.length > maxCalls) {
        bump('batchRejectedCalls')
        audit({ ts: Date.now(), batchId, tool: BATCH_TOOL_NAME, status: 'rejected_precheck', reason: 'too_many_calls', total: input.length, startedAt, endedAt: Date.now(), calls: [] })
        return 'batch_tools rejected: ' + input.length + ' calls exceeds max ' + maxCalls + '. Split into smaller batches.'
      }

      const rejected = []
      const valid = []
      for (let i = 0; i < input.length; i++) {
        const item = input[i]
        const name = item && typeof item.tool === 'string' ? item.tool.trim() : ''
        if (!name) { rejected.push({ index: i + 1, tool: '', error: 'missing tool name' }); continue }
        if (blocked.has(name)) { rejected.push({ index: i + 1, tool: name, error: 'not allowed inside batch_tools; call directly' }); continue }
        if (!allowAll && !allowList.has(name)) { rejected.push({ index: i + 1, tool: name, error: 'not in batchAllowedTools' }); continue }
        let rawArgs
        try {
          rawArgs = item && item.arguments === undefined ? '{}' : (typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments))
        } catch {
          rejected.push({ index: i + 1, tool: name, error: 'arguments are not serializable JSON' })
          continue
        }
        if (typeof rawArgs !== 'string' || rawArgs.length === 0) rawArgs = '{}'
        const deps = []
        if (item && item.dependsOn !== undefined) {
          if (!Array.isArray(item.dependsOn)) {
            rejected.push({ index: i + 1, tool: name, error: 'dependsOn must be an array of 1-based call indices' })
            continue
          }
          let depOk = true
          for (const rawDep of item.dependsOn) {
            if (!Number.isInteger(rawDep) || rawDep < 1 || rawDep > input.length) {
              rejected.push({ index: i + 1, tool: name, error: 'dependsOn contains an invalid call index: ' + String(rawDep) })
              depOk = false
              break
            }
            if (rawDep === i + 1) {
              rejected.push({ index: i + 1, tool: name, error: 'dependsOn cannot reference itself' })
              depOk = false
              break
            }
            if (!deps.includes(rawDep)) deps.push(rawDep)
          }
          if (!depOk) continue
        }
        const itemRetries = item && item.retries !== undefined ? item.retries : undefined
        valid.push({ index: i + 1, name, rawArgs, dependsOn: deps, itemRetries, duplicateOf: null })
      }
      if (rejected.length > 0) {
        bump('batchRejectedCalls')
        audit({
          ts: Date.now(), batchId, tool: BATCH_TOOL_NAME, status: 'rejected_precheck', reason: 'invalid_calls',
          total: input.length, startedAt, endedAt: Date.now(),
          calls: rejected.map(r => ({ index: r.index, callId: batchId + ':' + r.index, tool: r.tool, status: 'not_executed', error: r.error }))
        })
        return 'batch_tools rejected (nothing was executed):\n' + rejected.map(r => '#' + r.index + ' ' + (r.tool || '(missing)') + ': ' + r.error).join('\n')
      }

      // ---- duplicate detection (tool + canonical arguments) ----
      let dupCount = 0
      if (dedupe) {
        const firstSeen = new Map()
        for (const item of valid) {
          const key = item.name + '\u0000' + canonicalArgs(item.rawArgs)
          if (firstSeen.has(key)) {
            item.duplicateOf = firstSeen.get(key)
            dupCount++
          } else {
            firstSeen.set(key, item.index)
          }
        }
      }

      // ---- dependency waves (topological levels) ----
      const n = valid.length
      const level = new Array(n).fill(-1)
      const visiting = new Set()
      let cycleError = ''
      function levelOf(i) {
        if (level[i] >= 0) return level[i]
        if (visiting.has(i)) {
          cycleError = 'dependency cycle involving call #' + (i + 1)
          return 0
        }
        visiting.add(i)
        const item = valid[i]
        let l = 0
        if (item.duplicateOf !== null) l = Math.max(l, levelOf(item.duplicateOf - 1))
        for (const dep of item.dependsOn) {
          if (cycleError) break
          const dl = levelOf(dep - 1)
          l = Math.max(l, dl + 1)
        }
        visiting.delete(i)
        level[i] = l
        return l
      }
      for (let i = 0; i < n && !cycleError; i++) levelOf(i)
      if (cycleError) {
        bump('batchRejectedCalls')
        audit({ ts: Date.now(), batchId, tool: BATCH_TOOL_NAME, status: 'rejected_precheck', reason: 'dependency_cycle', error: cycleError, total: input.length, startedAt, endedAt: Date.now(), calls: [] })
        return 'batch_tools rejected (nothing was executed):\n#' + input.length + ' dependency error: ' + cycleError
      }
      const levelCount = n === 0 ? 0 : Math.max(...level) + 1
      const waveIndices = []
      for (let l = 0; l < levelCount; l++) {
        const wave = []
        for (let i = 0; i < n; i++) {
          if (level[i] === l && valid[i].duplicateOf === null) wave.push(i)
        }
        waveIndices.push(wave)
      }

      // ---- execution state ----
      const slots = new Array(n).fill(null)
      let anyBatchError = null
      let lastErrorText = ''
      let concludedAny = false
      let retryTotal = 0
      let skippedCount = 0
      let executedUnique = 0
      let waveCount = 0
      const deferredContexts = []

      function mapResults(tokens, results) {
        const mapped = new Array(tokens.length).fill(null)
        const leftovers = []
        for (const entry of results) {
          const cid = entry && entry.callId
          const pos = cid ? tokens.findIndex(t => t.id === cid) : -1
          if (pos >= 0 && mapped[pos] === null) mapped[pos] = entry
          else leftovers.push(entry)
        }
        for (let k = 0; k < tokens.length; k++) {
          if (mapped[k] === null && leftovers.length > 0) mapped[k] = leftovers.shift()
        }
        return mapped
      }

      async function executeIndices(indices) {
        const tokens = indices.map(i => ({
          type: 'tool-call',
          id: 'batch_' + String(execSafe.callId || 'call').slice(-32) + '_' + (i + 1),
          name: valid[i].name,
          arguments: valid[i].rawArgs
        }))
        let batchResult = null
        let batchError = null
        if (!ctx.tools || typeof ctx.tools.execute !== 'function') {
          const msg = 'tools.execute is unavailable in this host'
          for (let k = 0; k < indices.length; k++) {
            slots[indices[k]] = { settled: null, missing: true, approval: undefined, failedReason: msg }
          }
          return { error: new Error(msg), resultsCount: 0 }
        }
        try {
          const request = {
            calls: tokens,
            ...(execSafe.signal !== undefined ? { signal: execSafe.signal } : {}),
            ...(execSafe.agent !== undefined ? { agent: execSafe.agent } : {}),
            ...(execSafe.toolStep !== undefined ? { toolStep: execSafe.toolStep } : {}),
            ...(maxParallel > 0 ? { maxParallelToolCalls: maxParallel } : {})
            // Deliberately no `log`: only the outer batch_tools call is recorded in
            // the session; inner calls still go through policy/approval/post-execute.
          }
          batchResult = await ctx.tools.execute(request)
        } catch (error) {
          batchError = error
          bump('batchPartialErrors')
          batchResult = recoverBatchResult(error)
        }
        if (batchResult && Array.isArray(batchResult.additionalContexts)) {
          for (const context of batchResult.additionalContexts) deferredContexts.push(context)
        }
        if (batchResult && batchResult.concluded === true) concludedAny = true
        const results = batchResult && Array.isArray(batchResult.results) ? batchResult.results : []
        const mapped = mapResults(tokens, results)
        for (let k = 0; k < indices.length; k++) {
          const entry = mapped[k]
          const hasResult = entry && typeof entry === 'object' && Object.prototype.hasOwnProperty.call(entry, 'result')
          const settled = hasResult ? entry.result : entry
          const approval = settled && typeof settled === 'object'
            ? (settled.approval !== undefined ? settled.approval : settled.approved)
            : (entry && typeof entry === 'object' ? (entry.approval !== undefined ? entry.approval : entry.approved) : undefined)
          if (!settled) {
            slots[indices[k]] = { settled: null, missing: true, approval, retries: slots[indices[k]] && slots[indices[k]].retries }
          } else {
            slots[indices[k]] = { settled, missing: false, approval, retries: slots[indices[k]] && slots[indices[k]].retries }
          }
        }
        return { error: batchError, resultsCount: results.length }
      }

      function effectiveStatus(i) {
        const item = valid[i]
        if (item.duplicateOf !== null) return effectiveStatus(item.duplicateOf - 1)
        const slot = slots[i]
        if (!slot) return 'missing'
        if (slot.skipped) return 'skipped'
        if (slot.missing || !slot.settled) return 'missing'
        if (slot.settled.isError === true) return 'error'
        return 'ok'
      }

      for (let l = 0; l < waveIndices.length; l++) {
        const wave = waveIndices[l]
        if (wave.length === 0) continue
        const runnable = []
        for (const i of wave) {
          const item = valid[i]
          let blockedBy = null
          for (const dep of item.dependsOn) {
            const st = effectiveStatus(dep - 1)
            if (st === 'error' || st === 'missing' || st === 'skipped') { blockedBy = dep; break }
          }
          if (blockedBy !== null) {
            slots[i] = { settled: null, missing: false, skipped: true, skippedDependency: blockedBy }
            skippedCount++
            bump('batchDependencySkips')
          } else {
            runnable.push(i)
          }
        }
        if (runnable.length === 0) continue
        waveCount++
        bump('batchWaves')
        const outcome = await executeIndices(runnable)
        if (outcome.error) { anyBatchError = outcome.error; lastErrorText = shortError(outcome.error) }
        for (const i of runnable) {
          const slot = slots[i]
          if (slot) slot.firstAttemptMissing = slot.missing
        }
        // Independent retries for failed/missing read-only calls.
        for (const i of runnable) {
          const item = valid[i]
          const attempts = retryAllowed(item.name, item.itemRetries)
          let slot = slots[i]
          // Attribution: a failed call with a retry budget but no retry permission
          // is counted separately from "retries disabled" and from actual retries.
          if (attempts === 0 && retryBudget(item.itemRetries) > 0 && slot
              && (slot.missing || !slot.settled || slot.settled.isError === true)) {
            bump('batchRetryPolicyDenied')
          }
          let attempt = 0
          while (attempt < attempts && slot && (slot.missing || !slot.settled || slot.settled.isError === true)) {
            attempt++
            retryTotal++
            bump('batchRetryCalls')
            const retryOutcome = await executeIndices([i])
            if (retryOutcome.error) { anyBatchError = retryOutcome.error; lastErrorText = shortError(retryOutcome.error) }
            slot = slots[i]
            if (slot) slot.retries = attempt
          }
        }
        executedUnique += runnable.length
      }

      for (const context of deferredContexts) {
        try { if (typeof execSafe.deferContext === 'function') execSafe.deferContext(context) } catch { /* ignore */ }
      }
      if (concludedAny) {
        try { if (typeof execSafe.concludeTurn === 'function') execSafe.concludeTurn() } catch { /* ignore */ }
      }

      // ---- format output in model order ----
      const out = []
      let finishedCount = 0
      let okCount = 0
      let errorCount = 0
      let missingCount = 0
      let nonTextCount = 0
      const auditCalls = []
      const payloads = []

      for (let i = 0; i < n; i++) {
        const item = valid[i]
        const tokenId = 'batch_' + String(execSafe.callId || 'call').slice(-32) + '_' + (i + 1)
        const slot = slots[i]
        if (item.duplicateOf !== null) {
          out.push('\n## [' + (i + 1) + '] ' + item.name + ' -> DUPLICATE of [' + item.duplicateOf + '] (not executed; reuse result [' + item.duplicateOf + '])')
          auditCalls.push({ index: i + 1, callId: tokenId, tool: item.name, status: 'duplicate', duplicateOf: item.duplicateOf })
          continue
        }
        if (slot && slot.skipped) {
          out.push('\n## [' + (i + 1) + '] ' + item.name + ' -> SKIPPED (dependency #' + slot.skippedDependency + ' failed; not executed)')
          auditCalls.push({ index: i + 1, callId: tokenId, tool: item.name, status: 'skipped_dependency', skippedDependency: slot.skippedDependency })
          continue
        }
        const settled = slot && slot.settled
        if (!slot || !settled) {
          missingCount++
          out.push('\n## [' + (i + 1) + '] ' + item.name + ' -> MISSING RESULT (not executed or not reported by host)')
          auditCalls.push({ index: i + 1, callId: tokenId, tool: item.name, status: 'missing', approval: slot && slot.approval, retries: slot && slot.retries })
          continue
        }
        finishedCount++
        const ok = settled.isError !== true
        let body = ''
        let hasNonText = false
        if (Array.isArray(settled.content)) {
          body = settled.content.map(block => {
            if (block && block.type === 'text' && typeof block.text === 'string') return block.text
            hasNonText = true
            return '[non-text ' + (block && block.type ? block.type : 'unknown') + ' block not returned by batch_tools; call the tool directly for full multimodal output]'
          }).join('\n')
        } else if (typeof settled.content === 'string') {
          body = settled.content
        }
        if (hasNonText) {
          nonTextCount++
          bump('batchNonTextResults')
        }
        const trimmed = body.trim()
        const errMsg = !ok && trimmed.length === 0 && settled.error && settled.error.message ? settled.error.message : ''
        const text = trimmed || errMsg || '(empty)'
        let statusText
        if (hasNonText) statusText = 'NON-TEXT'
        else if (ok) { okCount++; statusText = 'OK' }
        else { errorCount++; statusText = 'ERROR' }
        out.push('\n## [' + (i + 1) + '] ' + item.name + ' -> ' + statusText + ' (' + text.length + ' chars)\n' + text)
        payloads.push(text)
        const errorSummary = !ok ? (settled.error && settled.error.message ? String(settled.error.message).slice(0, 300) : (trimmed ? '' : 'error')) : undefined
        auditCalls.push({
          index: i + 1, callId: tokenId, tool: item.name,
          status: hasNonText ? 'non_text' : (ok ? 'ok' : 'error'),
          approval: slot.approval, error: errorSummary || undefined, nonText: hasNonText || undefined,
          retries: slot.retries || undefined
        })
      }

      const status = anyBatchError ? 'partial_error'
        : (errorCount > 0 || missingCount > 0 || nonTextCount > 0 || dupCount > 0 || skippedCount > 0 ? 'completed_with_issues' : 'ok')
      const outputText = out.join('\n')
      const outputBytes = Buffer.byteLength(outputText, 'utf8')
      const outputTokensEst = estimateTokens(outputText)
      const savedRoundTrips = Math.max(0, executedUnique - 1)

      bump('batchToolCalls')
      bump('batchExecutedCalls', executedUnique)
      bump('batchDuplicatesSkipped', dupCount)
      bump('batchSavedRoundTrips', savedRoundTrips)
      bump('batchOutputBytes', outputBytes)
      bump('batchOutputTokensEst', outputTokensEst)

      audit({
        ts: Date.now(), batchId, tool: BATCH_TOOL_NAME, status,
        total: n, finished: finishedCount, ok: okCount, errors: errorCount,
        missing: missingCount, nonText: nonTextCount, duplicates: dupCount, skipped: skippedCount,
        partialRecovered: Boolean(anyBatchError),
        error: lastErrorText || undefined,
        startedAt, endedAt: Date.now(), durationMs: Date.now() - startedAt,
        waves: waveCount, retries: retryTotal, savedRoundTrips,
        outputBytes, outputTokensEst, calls: auditCalls
      })

      const header = anyBatchError
        ? 'batch_tools: ' + finishedCount + '/' + n + ' call(s) finished; batch ended with error: '
          + lastErrorText + ' (partial results recovered where the host reported them).'
        : 'batch_tools: ' + finishedCount + '/' + n + ' call(s) finished.'
      const schedulingNote = (waveCount > 1 || retryTotal > 0 || dupCount > 0 || skippedCount > 0)
        ? '\nbatch_tools scheduling: waves=' + waveCount + ', retries=' + retryTotal
          + ', duplicates=' + dupCount + ', dependency-skips=' + skippedCount + '.'
        : ''
      return header + schedulingNote + outputText
    }
  }
}
