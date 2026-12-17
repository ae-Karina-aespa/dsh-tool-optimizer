/**
 * grep tool-output transform (0.6.0, unreleased).
 *
 * Recognized host format (dsh-tool-fs-search/src/grep.ts):
 *   Found N matches
 *   Found K of N matches
 *   \n\n
 *   <path>\nLine <n>: <text>\nLine <n>: <text>
 *   \n\n<next path>...
 *   \n\n(Full grep result stored at: <locator>. <hint>)
 *
 * Only the exact grouped format is recognized. Partial searches (with the
 * "Incomplete result" note) and malformed blocks are skipped conservatively.
 * Kept file blocks are returned verbatim: paths, line numbers and match text
 * are never clamped or re-numbered. All strong-error match lines from omitted
 * blocks are retained in an important-lines section.
 */

import { isStrongErrorLine } from './window.js'

function isBlank(line) { return line === '' }

function parseGrep(text) {
  if (typeof text !== 'string' || !text.startsWith('Found ')) return null
  const lines = text.split('\n')
  const header = lines[0]
  if (!/^Found \d+(?: of \d+)? matches?$/.test(header)) return null
  if (lines.length < 3 || lines[1] !== '') return null

  let footerStart = lines.length
  for (let i = lines.length - 1; i >= 2; i--) {
    const line = lines[i]
    if (/^\((?:Full grep result stored at:|The complete result could not be saved;)/.test(line) && line.endsWith(')')) {
      footerStart = i
      break
    }
  }
  let bodyEnd = footerStart
  while (bodyEnd > 2 && isBlank(lines[bodyEnd - 1])) bodyEnd--

  const blocks = []
  let current = null
  for (let i = 2; i < bodyEnd; i++) {
    const line = lines[i]
    if (isBlank(line)) {
      if (current) {
        if (current.lines.length === 0) return null
        blocks.push(current)
        current = null
      }
      continue
    }
    if (/^Line \d+: /.test(line)) {
      if (!current) return null
      // Original line numbers must be positive integers.
      const m = /^Line (\d+): /.exec(line)
      if (!m || Number(m[1]) < 1) return null
      current.lines.push(line)
    } else {
      if (current) {
        if (current.lines.length === 0) return null
        blocks.push(current)
        current = null
      }
      current = { path: line, lines: [], startLine: i + 1 }
    }
  }
  if (current) {
    if (current.lines.length === 0) return null
    blocks.push(current)
  }
  if (blocks.length === 0) return null
  for (const block of blocks) {
    block.startLine = block.startLine || 0
    block.endLine = block.startLine + 1 + block.lines.length - 1
  }
  // Reject any trailing junk between body and footer other than blanks.
  const footer = footerStart < lines.length ? lines.slice(footerStart).join('\n') : ''
  return { header, lines, blocks, bodyEnd, footerStart, footer }
}

export function grepTransform(text, cfg) {
  if (typeof text !== 'string' || text.length === 0) return { recognized: true, candidate: null }
  if (text.includes('(Incomplete result: ripgrep reported an error')) return { recognized: true, candidate: null }
  const parsed = parseGrep(text)
  if (!parsed) return { recognized: true, candidate: null }
  const { header, lines, blocks, footer } = parsed
  if (text.length < Math.max(700, Math.min(Number(cfg.minChars) || 0, 1500))) return { recognized: true, candidate: null }
  if (blocks.length < 2) return { recognized: true, candidate: null }

  const blockTexts = blocks.map(b => [[b.path], ...b.lines].join('\n'))
  const hardBudget = Math.max(600, Number(cfg.budgetChars) || 8000)
  const adaptive = Math.floor(text.length * (Number(cfg.keepRatioMax) || 0.8)) - 420
  const target = Math.max(500, Math.min(hardBudget, adaptive))
  const reserve = header.length + footer.length + 380
  const available = Math.max(200, target - reserve)

  let kept = 0
  let used = 0
  for (let i = 0; i < blocks.length; i++) {
    const len = blockTexts[i].length + 2
    if (used + len > available && kept > 0) break
    if (used + len > available && kept === 0) {
      // Even the first complete block does not fit: do not trim match text.
      return { recognized: true, candidate: null }
    }
    kept++
    used += len
  }
  if (kept >= blocks.length) return { recognized: true, candidate: null }

  const omittedBlocks = blocks.slice(kept)
  const firstOmitted = omittedBlocks[0]
  const lastOmitted = omittedBlocks[omittedBlocks.length - 1]
  const omittedStartLine = firstOmitted.startLine
  const omittedEndLine = lastOmitted.endLine
  const omittedMatches = omittedBlocks.reduce((n, b) => n + b.lines.length, 0)
  const omittedSource = lines.slice(omittedStartLine - 1, omittedEndLine).join('\n')

  const important = []
  for (const block of omittedBlocks) {
    for (const row of block.lines) {
      // Preserve all lines that the shared quality gate treats as strong errors.
      if (isStrongErrorLine(row)) important.push(row)
    }
  }

  const parts = [header, '', blockTexts.slice(0, kept).join('\n\n')]
  parts.push('[... omitted L' + omittedStartLine + '-L' + omittedEndLine + ' ('
    + omittedBlocks.length + ' files / ' + omittedMatches + ' matches / ' + omittedSource.length + ' chars) ...]')
  if (important.length > 0) {
    const unique = [...new Set(important)]
    parts.push('[... important grep matches kept from omitted region (' + unique.length + ' error-like matches) ...]\n' + unique.join('\n'))
  }
  if (footer) parts.push(footer)
  const body = parts.join('\n\n')
  if (body.length >= text.length) return { recognized: true, candidate: null }

  return {
    recognized: true,
    candidate: {
      body,
      kind: 'grep-window',
      lossiness: 'lossy_truncation',
      strategy: 'grep-group-window',
      tool: 'grep',
      details: {
        mode: 'grep',
        strategy: 'grep-window',
        omittedStartLine,
        omittedEndLine,
        omittedLines: omittedEndLine - omittedStartLine + 1,
        omittedChars: omittedSource.length,
        keptBlocks: kept,
        omittedBlocks: omittedBlocks.length,
        omittedMatches,
        keptMatches: blocks.slice(0, kept).reduce((n, b) => n + b.lines.length, 0),
        totalBlocks: blocks.length,
        totalMatches: blocks.reduce((n, b) => n + b.lines.length, 0),
        errorLinesDropped: 0
      }
    }
  }
}
