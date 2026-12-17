/**
 * Reversible spill storage: host spillStore first, private fallback directory
 * second. Local spill files are subject to retention and total-size quotas.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex')
}

export function createSpiller(ctx, cfg) {
  const spillRoot = cfg.spillDir
  const known = new Map()
  let lastCleanupAt = 0
  let cleanupPromise = null

  function remember(id, locator, hint, digest, bytes, tool) {
    if (!id || typeof locator !== 'string') return
    known.set(id, { locator, hint: hint || '', sha256: digest || '', bytes: bytes || 0, tool: tool || 'unknown' })
    if (known.size > 2000) {
      const first = known.keys().next().value
      if (first !== undefined) known.delete(first)
    }
  }
  function resolve(id) {
    return known.get(id)
  }

  async function walk(dir, files) {
    let entries
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full, files)
      else if (entry.isFile()) {
        try {
          const st = await fs.stat(full)
          files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs })
        } catch { /* ignore */ }
      }
    }
  }

  async function cleanup(options) {
    const force = Boolean(options && options.force)
    if (!spillRoot) return { removed: 0, bytesFreed: 0, totalBytes: 0 }
    const now = Date.now()
    const interval = Number(cfg.spillCleanupIntervalMs) || 0
    if (!force && interval > 0 && now - lastCleanupAt < interval) {
      return { removed: 0, bytesFreed: 0, totalBytes: 0, skipped: true }
    }
    if (cleanupPromise) return cleanupPromise
    cleanupPromise = (async () => {
      const files = []
      await walk(spillRoot, files)
      lastCleanupAt = now
      let removed = 0
      let bytesFreed = 0
      const retention = Number(cfg.spillRetentionMs) || 0
      const maxTotal = Number(cfg.maxSpillTotalBytes) || 0
      const keep = []
      for (const f of files) {
        if (retention > 0 && now - f.mtimeMs > retention) {
          try { await fs.unlink(f.path); removed++; bytesFreed += f.size } catch { keep.push(f) }
        } else keep.push(f)
      }
      let total = keep.reduce((sum, f) => sum + f.size, 0)
      if (maxTotal > 0 && total > maxTotal) {
        keep.sort((a, b) => a.mtimeMs - b.mtimeMs)
        for (const f of keep) {
          if (total <= maxTotal) break
          try { await fs.unlink(f.path); removed++; bytesFreed += f.size; total -= f.size } catch { /* ignore */ }
        }
      }
      return { removed, bytesFreed, totalBytes: Math.max(0, total), totalBefore: files.reduce((s, f) => s + f.size, 0) }
    })()
    try { return await cleanupPromise } finally { cleanupPromise = null }
  }

  async function spillOriginal(text, exec, toolName, sessionId, id) {
    const digest = sha256Hex(text)
    const bytes = Buffer.byteLength(text, 'utf8')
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
          const hint = typeof ref.retrievalHint === 'string' ? ref.retrievalHint : ''
          remember(id, ref.locator, hint, digest, bytes, toolName)
          void cleanup().catch(() => {})
          return { locator: ref.locator, hint: hint, sha256: digest, tool: toolName }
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
      // Integrity sidecar lets optimizer_expand verify the original hash even
      // after a process restart (the in-memory map is gone by then).
      try {
        await fs.writeFile(file + '.meta.json', JSON.stringify({
          id, tool: toolName, sha256: digest, bytes, ts: Date.now()
        }), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      } catch { /* verification falls back to the in-memory hash */ }
      remember(id, file, 'Use optimizer_expand with offset/limit or pattern, or read/grep on this path.', digest, bytes, toolName)
      void cleanup().catch(() => {})
      return { locator: file, hint: 'Use optimizer_expand with offset/limit or pattern, or read/grep on this path.', sha256: digest, tool: toolName }
    } catch { return null }
  }

  return { spillOriginal, cleanup, remember, resolve }
}
