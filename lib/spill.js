/**
 * Reversible spill storage: host spillStore first, private fallback directory second.
 */

import fs from 'node:fs/promises'
import path from 'node:path'

export function createSpiller(ctx, cfg) {
  const spillRoot = cfg.spillDir

  async function spillOriginal(text, exec, toolName, sessionId, id) {
    let store
    try { store = typeof ctx.get === 'function' ? ctx.get('spillStore') : undefined } catch { store = undefined }
    if (store && typeof store.saveText === 'function' && sessionId) {
      try {
        const ref = await store.saveText({
          owner: { sessionId },
          source: { kind: 'tool', toolName, callId: String(exec.callId ?? id), label: 'result' },
          suggestedName: toolName + '.txt',
          content: text
        })
        if (ref && typeof ref.locator === 'string' && ref.locator.length > 0) {
          return { locator: ref.locator, hint: typeof ref.retrievalHint === 'string' ? ref.retrievalHint : '' }
        }
      } catch { /* fall through to private file */ }
    }
    try {
      const safeSession = String(sessionId || 'global').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'global'
      const safeTool = String(toolName || 'tool').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40) || 'tool'
      const dir = path.join(spillRoot, safeSession)
      await fs.mkdir(dir, { recursive: true, mode: 0o700 })
      const file = path.join(dir, safeTool + '-' + Date.now().toString(36) + '-' + id + '.txt')
      await fs.writeFile(file, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      return { locator: file, hint: 'Use read with offset/limit, or grep on this path.' }
    } catch { return null }
  }

  return { spillOriginal }
}
