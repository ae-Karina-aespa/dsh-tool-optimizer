/**
 * Builder for the optional `batch_tools` tool definition.
 * Self-contained (no host imports): emits a plain ToolDefinition object with a
 * raw JSON Schema (supported subset) so the host registry can register it
 * directly, without depending on `@deepseek-ai/dsh-tools` at load time.
 */

export const BATCH_TOOL_NAME = 'batch_tools'

export const BATCH_DEFAULTS = {
  batchTool: true,
  batchMaxCalls: 8,
  batchBlockedTools: [BATCH_TOOL_NAME, 'ask_user_question', 'present', 'send_message', 'read_image'],
  batchAllowedTools: []
}

/**
 * @param {object} cfg normalized plugin config (already merged with defaults)
 * @param {object} ctx cordis context (needs ctx.tools.execute at call time)
 * @param {Function} [track] optional metric callback (field, delta?)
 */
export function createBatchToolDefinition(cfg, ctx, track) {
  const maxCalls = Math.max(1, Math.min(16, Number(cfg.batchMaxCalls) || BATCH_DEFAULTS.batchMaxCalls))
  const blocked = new Set((Array.isArray(cfg.batchBlockedTools) ? cfg.batchBlockedTools : BATCH_DEFAULTS.batchBlockedTools).map(String))
  blocked.add(BATCH_TOOL_NAME)
  const allowList = new Set((Array.isArray(cfg.batchAllowedTools) ? cfg.batchAllowedTools : []).map(String))
  const useAllow = allowList.size > 0

  let description = 'Run independent tool calls in ONE step (max ' + maxCalls + ') to save model round-trips. '
    + 'Only batch calls that do not depend on each other (e.g. read several files, fetch several URLs). '
    + 'Never batch dependent steps (edit then test), interactive tools, or commands one shell call can combine.'
  if (cfg.batchWorkflowGuidance !== false) {
    description += ' For multi-step work, keep a short checklist and batch independent items per round (3-6); after results, verify the checklist and continue.'
  }

  return {
    name: BATCH_TOOL_NAME,
    description,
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
      if (input.length === 0) {
        if (track) track('batchRejectedCalls')
        return 'batch_tools rejected: calls is empty. Provide [{tool, arguments}, ...].'
      }
      if (input.length > maxCalls) {
        if (track) track('batchRejectedCalls')
        return 'batch_tools rejected: ' + input.length + ' calls exceeds max ' + maxCalls + '. Split into smaller batches.'
      }
      const rejected = []
      const valid = []
      for (let i = 0; i < input.length; i++) {
        const item = input[i]
        const name = item && typeof item.tool === 'string' ? item.tool.trim() : ''
        if (!name) { rejected.push('#' + (i + 1) + ': missing tool name'); continue }
        if (blocked.has(name)) { rejected.push('#' + (i + 1) + ' ' + name + ': not allowed inside batch_tools; call directly'); continue }
        if (useAllow && !allowList.has(name)) { rejected.push('#' + (i + 1) + ' ' + name + ': not in batchAllowedTools'); continue }
        let rawArgs
        try {
          rawArgs = item && item.arguments === undefined ? '{}' : (typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments))
        } catch {
          rejected.push('#' + (i + 1) + ' ' + name + ': arguments are not serializable JSON')
          continue
        }
        if (typeof rawArgs !== 'string' || rawArgs.length === 0) rawArgs = '{}'
        valid.push({ index: i + 1, name, rawArgs })
      }
      if (rejected.length > 0) {
        if (track) track('batchRejectedCalls')
        return 'batch_tools rejected (nothing was executed):\n' + rejected.join('\n')
      }
      const tokens = valid.map((v, j) => ({
        type: 'tool-call',
        id: 'batch_' + String(exec && exec.callId ? exec.callId : 'call').slice(-32) + '_' + (j + 1),
        name: v.name,
        arguments: v.rawArgs
      }))
      if (track) {
        track('batchToolCalls')
        track('batchExecutedCalls', valid.length)
      }
      let batchResult
      try {
        if (!ctx.tools || typeof ctx.tools.execute !== 'function') {
          return 'batch_tools execution failed: tools.execute is unavailable in this host'
        }
        const request = {
          calls: tokens,
          signal: exec.signal,
          ...(exec.agent !== undefined ? { agent: exec.agent } : {}),
          ...(exec.toolStep !== undefined ? { toolStep: exec.toolStep } : {})
          // Deliberately no `log`: only the outer batch_tools call is recorded in
          // the session; inner calls still go through policy/approval/post-execute.
        }
        batchResult = await ctx.tools.execute(request)
      } catch (error) {
        return 'batch_tools execution failed: ' + (error && error.message ? error.message : String(error))
      }
      if (batchResult && Array.isArray(batchResult.additionalContexts)) {
        for (const context of batchResult.additionalContexts) {
          try { if (typeof exec.deferContext === 'function') exec.deferContext(context) } catch { /* ignore */ }
        }
      }
      if (batchResult && batchResult.concluded === true) {
        try { if (typeof exec.concludeTurn === 'function') exec.concludeTurn() } catch { /* ignore */ }
      }
      const results = batchResult && Array.isArray(batchResult.results) ? batchResult.results : []
      const out = ['batch_tools: ' + results.length + '/' + tokens.length + ' call(s) finished.']
      for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]
        const settled = results[i] && results[i].result
        if (!settled) {
          out.push('\n## [' + (i + 1) + '] ' + token.name + ' -> MISSING RESULT')
          continue
        }
        const ok = settled.isError !== true
        let body = ''
        if (Array.isArray(settled.content)) {
          body = settled.content.map(block => {
            if (block && block.type === 'text' && typeof block.text === 'string') return block.text
            return '[non-text ' + (block && block.type ? block.type : 'unknown') + ' block omitted; call tool directly]'
          }).join('\n')
        } else if (typeof settled.content === 'string') {
          body = settled.content
        }
        const trimmed = body.trim()
        const errMsg = !ok && trimmed.length === 0 && settled.error && settled.error.message ? settled.error.message : ''
        const text = trimmed || errMsg || '(empty)'
        out.push('\n## [' + (i + 1) + '] ' + token.name + ' -> ' + (ok ? 'OK' : 'ERROR') + ' (' + text.length + ' chars)\n' + text)
      }
      return out.join('\n')
    }
  }
}
