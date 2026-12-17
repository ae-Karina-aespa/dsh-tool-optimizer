/**
 * glob tool-output transform (0.6.0, unreleased).
 *
 * Recognized host format (dsh-tool-fs-search/src/glob.ts):
 *   path\npath\n...                      (complete path list, exact order)
 *   or path lines + blank line + "(Showing K of N paths... <recovery>)"
 *   No files found                       (small / untouched)
 *
 * Partial searches are skipped conservatively. Kept path lines are exact and
 * retain original order; the transform keeps a head+bounded tail and never
 * rewrites a path. Full original text is always recoverable from spill.
 */

import { isStrongErrorLine } from './window.js'

function isBlank(line) { return line === '' }

function parseGlob(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  if (text.includes('(Incomplete result: ripgrep reported an error')) return { partial: true }
  if (text.trim() === 'No files found') return { empty: true }
  const lines = text.split('\n')
  let footerStart = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\(Showing \d+ of \d+ paths.*\)$/.test(lines[i])) { footerStart = i; break }
  }
  let bodyEnd = lines.length
  let footer = ''
  let showing = null
  if (footerStart >= 0) {
    // Footer must be the last non-empty block; reject wrapped/malformed footers.
    if (footerStart !== lines.length - 1) return null
    footer = lines[footerStart]
    const m = /^\(Showing (\d+) of (\d+) paths/.exec(footer)
    if (!m) return null
    showing = { shown: Number(m[1]), total: Number(m[2]) }
    bodyEnd = footerStart
    while (bodyEnd > 0 && isBlank(lines[bodyEnd - 1])) bodyEnd--
  }
  if (bodyEnd <= 0) return null
  const bodyLines = lines.slice(0, bodyEnd)
  if (bodyLines.some(l => l === '')) return null
  // Paths must not look like optimizer/footer markers.
  if (bodyLines.some(l => l.startsWith('[...') && l.endsWith('...]'))) return null
  return { lines, bodyLines, footer, showing }
}

export function globTransform(text, cfg) {
  if (typeof text !== 'string' || text.length === 0) return { recognized: true, candidate: null }
  const parsed = parseGlob(text)
  if (!parsed || parsed.partial || parsed.empty) return { recognized: true, candidate: null }
  const { lines, bodyLines, footer, showing } = parsed
  if (text.length < Math.max(700, Math.min(Number(cfg.minChars) || 0, 1500))) return { recognized: true, candidate: null }
  const n = bodyLines.length
  if (n < 8) return { recognized: true, candidate: null }

  const hardBudget = Math.max(600, Number(cfg.budgetChars) || 8000)
  const adaptive = Math.floor(text.length * (Number(cfg.keepRatioMax) || 0.8)) - 420
  const target = Math.max(500, Math.min(hardBudget, adaptive))
  const reserve = footer.length + 360
  const available = Math.max(180, target - reserve)

  const headBudget = Math.max(80, Math.floor(available * 0.55))
  const tailBudget = Math.max(80, Math.floor(available * 0.35))
  const head = []
  let headUsed = 0
  for (let i = 0; i < n; i++) {
    const len = bodyLines[i].length + 1
    if (head.length > 0 && headUsed + len > headBudget) break
    head.push(i)
    headUsed += len
  }
  const tail = []
  let tailUsed = 0
  for (let i = n - 1; i >= head.length; i--) {
    const len = bodyLines[i].length + 1
    if (tail.length > 0 && tailUsed + len > tailBudget) break
    tail.unshift(i)
    tailUsed += len
  }
  const tailStart = tail.length > 0 ? tail[0] : n
  const headEnd = head.length
  if (headEnd >= tailStart) return { recognized: true, candidate: null }

  const kept = new Set([...head, ...tail])
  const important = []
  for (let i = headEnd; i < tailStart; i++) {
    if (isStrongErrorLine(bodyLines[i])) important.push(i)
  }
  const omittedStartIdx = headEnd
  const omittedEndIdx = tailStart - 1
  const omittedCount = tailStart - headEnd
  const omittedSource = bodyLines.slice(headEnd, tailStart).join('\n')

  const parts = [head.map(i => bodyLines[i]).join('\n')]
  if (omittedCount > 0) {
    const note = showing
      ? ' (kept ' + head.length + ' head + ' + tail.length + ' tail paths; host page showed ' + showing.shown + ' of ' + showing.total + ')'
      : ''
    parts.push('[... omitted L' + (omittedStartIdx + 1) + '-L' + (omittedEndIdx + 1) + ' ('
      + omittedCount + ' paths / ' + omittedSource.length + ' chars)' + note + ' ...]')
  }
  if (important.length > 0) {
    parts.push('[... important paths kept from omitted region (' + important.length + ') ...]\n'
      + important.map(i => bodyLines[i]).join('\n'))
  }
  if (tail.length > 0) parts.push(tail.map(i => bodyLines[i]).join('\n'))
  if (footer) parts.push(footer)

  const body = parts.join('\n\n')
  if (body.length >= text.length) return { recognized: true, candidate: null }

  // original line number for first omitted path in full text (footer is after body)
  const omittedStartLine = omittedStartIdx + 1
  const omittedEndLine = omittedEndIdx + 1
  return {
    recognized: true,
    candidate: {
      body,
      kind: 'glob-window',
      lossiness: 'lossy_truncation',
      strategy: 'glob-path-window',
      tool: 'glob',
      details: {
        mode: 'glob',
        strategy: 'glob-window',
        omittedStartLine,
        omittedEndLine,
        omittedLines: omittedCount,
        omittedChars: omittedSource.length,
        keptHeadPaths: head.length,
        keptTailPaths: tail.length,
        omittedPaths: omittedCount,
        totalPaths: n,
        truncatedHostPage: Boolean(showing),
        errorLinesDropped: 0
      }
    }
  }
}
