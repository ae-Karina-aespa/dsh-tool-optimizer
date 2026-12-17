/**
 * optimizer_expand: one-call readback for spilled originals.
 *
 * 0.5.0:
 * - Every response's heuristic token size is accumulated into
 *   `readbackTokensEst` so the Net Savings Engine can subtract readback cost.
 * - The spilled file is verified against its SHA-256 baseline (in-memory hash
 *   or `.meta.json` sidecar written at spill time); a mismatch refuses content.
 * - Only reads files under the local spillDir; never exposes arbitrary reads.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { estimateTokens } from './tokens.js'

export const EXPAND_TOOL_NAME = 'optimizer_expand'
const DEFAULT_LINES = 200
const MAX_LINES = 1000
const MAX_CHARS = 80000

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function insideRoot(root, target) {
  if (!root) return false
  const rel = path.relative(path.resolve(root), path.resolve(target))
  return rel !== '' && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * @param {object} cfg normalized config (needs spillDir)
 * @param {object} spiller createSpiller() instance (needs resolve)
 * @param {Function} [track] metric callback(field, delta)
 */
export function createExpandToolDefinition(cfg, spiller, track) {
  function bump(field, delta, meta) {
    if (typeof track === 'function') track(field, delta, meta)
  }
  function finish(text, linesReturned, sourceTool) {
    bump('expandLinesReturned', linesReturned, { tool: sourceTool || 'unknown' })
    bump('readbackTokensEst', estimateTokens(text), { tool: sourceTool || 'unknown', lines: linesReturned })
    return text
  }

  return {
    name: EXPAND_TOOL_NAME,
    description: 'Read the original spilled text referenced by an optimized tool result. '
      + 'Pass id from [tool-optimizer #id] or the locator path; offset is 1-based line number, limit lines (default 200, max 1000); '
      + 'pattern does a substring search with line numbers. The spilled file is integrity-checked against its SHA-256 baseline. '
      + 'Use only when omitted/condensed content is needed; do not re-read whole large files.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Marker id shown as [tool-optimizer #id]' },
        locator: { type: 'string', description: 'Original locator/path shown in the optimized header' },
        offset: { type: 'integer', minimum: 1, description: '1-based start line (default 1)' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LINES, description: 'Max lines to return (default 200)' },
        pattern: { type: 'string', description: 'Optional case-sensitive substring to find lines' },
        context: { type: 'integer', minimum: 0, maximum: 5, description: 'Context lines around pattern matches (default 1)' }
      }
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }]
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      bump('expandCalls')
      const input = args && typeof args === 'object' ? args : {}
      let ref = null
      let sourceTool = 'unknown'
      let id = typeof input.id === 'string' ? input.id.trim().replace(/^\[?tool-optimizer\s*#?/, '').replace(/\]$/, '') : ''
      if (id && spiller && typeof spiller.resolve === 'function') {
        ref = spiller.resolve(id)
        if (!ref) return finish('optimizer_expand failed: unknown id "' + id + '". Pass the locator path from the optimized header instead.', 0, sourceTool)
        if (ref.tool) sourceTool = String(ref.tool)
      }
      const locatorRaw = typeof input.locator === 'string' && input.locator.trim()
        ? input.locator.trim()
        : (ref ? ref.locator : '')
      if (!locatorRaw) return finish('optimizer_expand failed: provide id or locator from the optimized result header.', 0, sourceTool)
      const spillRoot = cfg && cfg.spillDir
      const target = path.resolve(locatorRaw)
      if (!insideRoot(spillRoot, target)) {
        const hint = ref && ref.hint ? ' Host retrieval hint: ' + ref.hint : ''
        return finish('optimizer_expand refused: locator is outside the local spill directory; it may be a host spillStore URI. Use the host retrieval hint instead.' + hint, 0, sourceTool)
      }
      let text
      try {
        text = await fs.readFile(target, 'utf8')
      } catch (error) {
        return finish('optimizer_expand failed: cannot read spilled file (' + (error && error.message ? error.message : String(error)) + ')', 0, sourceTool)
      }

      // ---- SHA-256 integrity verification + source-tool sidecar ----
      const digest = sha256Hex(text)
      let meta = null
      try { meta = JSON.parse(await fs.readFile(target + '.meta.json', 'utf8')) } catch { /* no sidecar */ }
      if (meta && typeof meta.tool === 'string' && meta.tool && sourceTool === 'unknown') sourceTool = meta.tool
      let baseline = ref && ref.sha256 ? ref.sha256 : ''
      if (!baseline && meta && typeof meta.sha256 === 'string' && meta.sha256.length === 64) baseline = meta.sha256
      let integrity
      if (baseline) {
        if (digest !== baseline) {
          return finish('[optimizer_expand] integrity check failed: sha256 mismatch for ' + path.basename(target)
            + ' (expected ' + baseline.slice(0, 16) + '..., got ' + digest.slice(0, 16)
            + '...). Refusing to return tampered content.', 0, sourceTool)
        }
        integrity = 'sha256 verified ' + digest.slice(0, 16)
      } else {
        integrity = 'no baseline hash; computed sha256 ' + digest.slice(0, 16)
      }

      const lines = text.split('\n')
      const resultCap = clampInt(input.limit, 1, MAX_LINES, DEFAULT_LINES)
      const pattern = typeof input.pattern === 'string' && input.pattern.length > 0 ? input.pattern : ''
      if (pattern) {
        const context = clampInt(input.context, 0, 5, 1)
        const picked = []
        const seen = new Set()
        for (let i = 0; i < lines.length && picked.length < resultCap; i++) {
          if (!lines[i].includes(pattern)) continue
          const start = Math.max(0, i - context)
          const end = Math.min(lines.length - 1, i + context)
          for (let j = start; j <= end && picked.length < resultCap; j++) {
            if (seen.has(j)) continue
            seen.add(j)
            picked.push(j)
          }
        }
        if (picked.length === 0) {
          return finish('[optimizer_expand] ' + path.basename(target) + ' (' + lines.length + ' lines): no lines contain pattern '
            + JSON.stringify(pattern) + '\n[integrity: ' + integrity + ']', 0, sourceTool)
        }
        picked.sort((a, b) => a - b)
        const body = picked.map(i => 'L' + (i + 1) + ': ' + lines[i]).join('\n')
        return finish('[optimizer_expand] ' + path.basename(target) + ' pattern=' + JSON.stringify(pattern)
          + ' matches shown: ' + picked.length + ' line(s) of ' + lines.length + '\n' + body
          + '\n[integrity: ' + integrity + ']', picked.length, sourceTool)
      }
      const offset = clampInt(input.offset, 1, Math.max(1, lines.length), 1)
      const start = offset - 1
      const selected = lines.slice(start, start + resultCap)
      let body = selected.join('\n')
      let truncated = false
      if (body.length > MAX_CHARS) {
        body = body.slice(0, MAX_CHARS)
        truncated = true
      }
      return finish('[optimizer_expand] ' + path.basename(target) + ' lines ' + offset + '-' + (offset + selected.length - 1)
        + ' of ' + lines.length + (truncated ? ' (output truncated at ' + MAX_CHARS + ' chars)' : '') + '\n' + body
        + '\n[integrity: ' + integrity + ']', selected.length, sourceTool)
    }
  }
}
