/**
 * Builder for the optional `batch_tools` tool definition.
 * Self-contained (local modules only, no host imports): emits a plain
 * ToolDefinition object with a raw JSON Schema so the host registry can
 * register it directly.
 *
 * Safety contract (0.3.x):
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
 */

import { DEFAULT_BATCH_ALLOWED_TOOLS } from './config.js'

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

  function bump(field, delta) {
    if (typeof track === 'function') track(field, delta)
  }
  function audit(entry) {
    if (!noteBatch) return
    try { noteBatch(entry) } catch { /* audit must never break execution */ }
  }

  const allowedNames = allowAll ? [] : Array.from(allowList).filter(name => !blocked.has(name))
  const allowText = allowAll ? 'all non-blocked tools' : allowedNames.join(', ')
  let description = 'PREFER THIS over separate calls whenever you need 2+ independent tool calls in one step (max ' + maxCalls + ' per batch): '
    + 'put the independent calls together (e.g. several ops_bash checks, ops_glob/ops_grep/ops_inspect_local_file reads, web_fetch/web_search lookups) to save model round-trips. '
    + 'Only batch calls that do not depend on each other; never batch dependent steps (edit then test), interactive tools, or commands one shell call can combine. '
    + 'Each call still goes through the host approval/guard pipeline. Batchable allowlist: ' + allowText + '.'
  if (cfg.batchWorkflowGuidance !== false) {
    description += ' For multi-step work, keep a short checklist and batch independent items per round; after results, verify each checklist item and continue.'
  }
  const guidanceText = cfg.batchWorkflowGuidance === false ? '' : (
    'Batch workflow (dsh-tool-optimizer): for multi-step work, first write a short checklist of concrete operations (use todo_write when available), '
    + 'then in each round send ALL independent pending operations together in ONE batch_tools call (2-' + maxCalls + ' calls; e.g. several ops_bash checks plus file reads or searches). '
    + 'Never batch dependent steps (edit then test) or interactive tools; after each batch returns, verify every checklist item against the OK / ERROR / missing result of its sub-call, update the checklist, then continue with the next batch. '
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
          description: 'Independent calls in order: [{tool, arguments}]',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              tool: { type: 'string', description: 'Tool name' },
              arguments: { type: 'object', additionalProperties: true, description: 'Tool arguments object' }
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
        valid.push({ index: i + 1, name, rawArgs })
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

      const tokens = valid.map((v, j) => ({
        type: 'tool-call',
        id: 'batch_' + String(execSafe.callId || 'call').slice(-32) + '_' + (j + 1),
        name: v.name,
        arguments: v.rawArgs
      }))
      bump('batchToolCalls')
      bump('batchExecutedCalls', valid.length)

      let batchResult
      let batchError = null
      if (!ctx.tools || typeof ctx.tools.execute !== 'function') {
        const msg = 'tools.execute is unavailable in this host'
        audit({
          ts: Date.now(), batchId, tool: BATCH_TOOL_NAME, status: 'failed', total: tokens.length, startedAt, endedAt: Date.now(), error: msg,
          calls: tokens.map((t, i) => ({ index: i + 1, callId: t.id, tool: t.name, status: 'not_executed', error: msg }))
        })
        return 'batch_tools execution failed: ' + msg
      }
      try {
        const request = {
          calls: tokens,
          ...(execSafe.signal !== undefined ? { signal: execSafe.signal } : {}),
          ...(execSafe.agent !== undefined ? { agent: execSafe.agent } : {}),
          ...(execSafe.toolStep !== undefined ? { toolStep: execSafe.toolStep } : {})
          // Deliberately no `log`: only the outer batch_tools call is recorded in
          // the session; inner calls still go through policy/approval/post-execute.
        }
        batchResult = await ctx.tools.execute(request)
      } catch (error) {
        batchError = error
        bump('batchPartialErrors')
        batchResult = recoverBatchResult(error)
        if (!batchResult) {
          const msg = shortError(error)
          audit({
            ts: Date.now(), batchId, tool: BATCH_TOOL_NAME, status: 'failed', total: tokens.length, startedAt, endedAt: Date.now(), error: msg,
            calls: tokens.map((t, i) => ({ index: i + 1, callId: t.id, tool: t.name, status: 'not_executed_or_unknown', error: msg }))
          })
          return 'batch_tools execution failed: ' + msg
        }
      }

      if (batchResult && Array.isArray(batchResult.additionalContexts)) {
        for (const context of batchResult.additionalContexts) {
          try { if (typeof execSafe.deferContext === 'function') execSafe.deferContext(context) } catch { /* ignore */ }
        }
      }
      if (batchResult && batchResult.concluded === true) {
        try { if (typeof execSafe.concludeTurn === 'function') execSafe.concludeTurn() } catch { /* ignore */ }
      }

      const results = batchResult && Array.isArray(batchResult.results) ? batchResult.results : []
      const out = []
      if (batchError) {
        out.push('batch_tools: ' + results.length + '/' + tokens.length + ' call(s) finished; batch ended with error: '
          + shortError(batchError) + ' (partial results recovered where the host reported them).')
      } else {
        out.push('batch_tools: ' + results.length + '/' + tokens.length + ' call(s) finished.')
      }

      const auditCalls = []
      let okCount = 0
      let errorCount = 0
      let missingCount = 0
      let nonTextCount = 0
      for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]
        const entry = results[i]
        const hasResult = entry && typeof entry === 'object' && Object.prototype.hasOwnProperty.call(entry, 'result')
        const settled = hasResult ? entry.result : entry
        const approval = settled && typeof settled === 'object'
          ? (settled.approval !== undefined ? settled.approval : settled.approved)
          : (entry && typeof entry === 'object' ? (entry.approval !== undefined ? entry.approval : entry.approved) : undefined)
        if (!settled) {
          missingCount++
          out.push('\n## [' + (i + 1) + '] ' + token.name + ' -> MISSING RESULT (not executed or not reported by host)')
          auditCalls.push({ index: i + 1, callId: token.id, tool: token.name, status: 'missing', approval })
          continue
        }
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
        out.push('\n## [' + (i + 1) + '] ' + token.name + ' -> ' + statusText + ' (' + text.length + ' chars)\n' + text)
        const errorSummary = !ok ? (settled.error && settled.error.message ? String(settled.error.message).slice(0, 300) : (trimmed ? '' : 'error')) : undefined
        auditCalls.push({
          index: i + 1, callId: token.id, tool: token.name,
          status: hasNonText ? 'non_text' : (ok ? 'ok' : 'error'),
          approval, error: errorSummary || undefined, nonText: hasNonText || undefined
        })
      }

      const status = batchError ? 'partial_error' : (errorCount > 0 || missingCount > 0 || nonTextCount > 0 ? 'completed_with_issues' : 'ok')
      audit({
        ts: Date.now(), batchId, tool: BATCH_TOOL_NAME, status,
        total: tokens.length, finished: results.length, ok: okCount, errors: errorCount,
        missing: missingCount, nonText: nonTextCount, partialRecovered: Boolean(batchError),
        error: batchError ? shortError(batchError) : undefined,
        startedAt, endedAt: Date.now(), calls: auditCalls
      })
      return out.join('\n')
    }
  }
}
