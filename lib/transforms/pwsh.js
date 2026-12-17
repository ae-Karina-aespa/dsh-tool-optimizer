/**
 * PowerShell tool-output transform (0.6.0, unreleased).
 *
 * The host renderer (dsh-tool-pwsh/src/render.ts) shapes output as:
 *   stdout text
 *   [stderr]
 *   stderr text
 *   [timed out after ...] / [stopped: ...] / [killed by signal: ...] / [exit code: N]
 * with truncation notices `[output truncated; full output: <path>]` appended to
 * the affected stream.
 *
 * Safety behavior:
 *   - stderr is preserved verbatim (complete error diagnostics);
 *   - all trailing status markers and truncation notices are preserved verbatim;
 *   - every strong error line in stdout is preserved (no maxErrorLines drop);
 *   - only stdout middle lines are omitted, with exact original line numbers;
 *   - code/diff/config/test/uncertain outputs are skipped by the router before
 *     this transform is considered; no ANSI/lossy normalization is applied here.
 */

import { isStrongErrorLine } from './window.js'

const ERROR_CONTEXT_RE = /^\s*(?:at\s+\S|Caused by:|During handling of|The above exception|File "|\s*\^+\s*$|[A-Za-z_][\w.]*(?:Exception|Error)\b|(?:Operation|Invalid|Timeout|ArgumentException|IOException)\b)/
const STATUS_RE = /(?:\bexit(?:ed)?(?:\s+code)?|\bstatus(?:\s+code)?|\breturncode\b|\breturn code\b|\bresult\b|\bsummary\b|\bconclusion\b|\bpassed\b|\bfailed\b|\bwritten\b|\bsaved\b|\bcreated\b|\bdeleted\b|\bcompleted?\b)\s*[:=]/i

const MARKER_RES = [
  /^\[exit code: -?\d+\]$/,
  /^\[timed out after \d+ms\]$/,
  /^\[stopped: .+\]$/,
  /^\[killed by signal: .+\]$/,
  /^\[still running after \d+ms; moved to background job .+\]$/,
  /^\[output truncated; full output: .+\]$/,
  /^\[sandbox:[^\]]*\]$/i,
  /^\[[^\]]*(?:sandbox|denied|escalation|runner failed)[^\]]*\]$/i
]

export function isPwshMarkerLine(line) {
  if (typeof line !== 'string') return false
  const t = line.trim()
  if (!t.startsWith('[') || !t.endsWith(']')) return false
  return MARKER_RES.some(re => re.test(t))
}

export function isPwshTruncationNotice(line) {
  return typeof line === 'string' && /^\[output truncated; full output: .+\]$/.test(line.trim())
}

/**
 * Split rendered pwsh text into preserved sections used by both the transform
 * and the quality validator. All returned text is exact except the marker and
 * stderr sections which are kept verbatim.
 */
export function splitPwshSections(text) {
  const rawLines = text.split('\n')
  let markerStart = rawLines.length
  while (markerStart > 0 && isPwshMarkerLine(rawLines[markerStart - 1])) markerStart--
  const coreLines = rawLines.slice(0, markerStart)
  const markerSuffix = markerStart < rawLines.length ? '\n' + rawLines.slice(markerStart).join('\n') : ''
  let stderrIndex = -1
  for (let i = 0; i < coreLines.length; i++) {
    if (coreLines[i] === '[stderr]') { stderrIndex = i; break }
  }
  let stdoutText
  let stderrSection = ''
  let separator = ''
  if (stderrIndex >= 0) {
    stdoutText = coreLines.slice(0, stderrIndex).join('\n')
    const tailLines = coreLines.slice(stderrIndex)
    stderrSection = tailLines.join('\n')
    separator = '\n'
  } else {
    stdoutText = coreLines.join('\n')
  }
  return {
    rawLines,
    coreLines,
    markerStart,
    markerSuffix,
    stdoutText,
    stderrIndex,
    stderrSection,
    separator
  }
}

function selectImportant(lines, start, end, maxLineChars) {
  const indices = new Set()
  for (let i = start; i < end; i++) {
    const line = lines[i]
    if (!line || !line.trim()) continue
    if (isStrongErrorLine(line)) {
      indices.add(i)
      // preceding context line when it is explicitly a traceback/frame line
      if (i - 1 >= start && ERROR_CONTEXT_RE.test(lines[i - 1])) indices.add(i - 1)
      for (let j = i + 1; j < end && j <= i + 12; j++) {
        if (!ERROR_CONTEXT_RE.test(lines[j])) break
        indices.add(j)
      }
    }
  }
  return indices
}

function collectSampleIndices(lines, start, end, skip, budgetChars, maxLines) {
  const avail = []
  for (let i = start; i < end; i++) {
    if (skip.has(i)) continue
    if (!lines[i] || !lines[i].trim()) continue
    avail.push(i)
  }
  if (avail.length === 0 || maxLines <= 0) return []
  let used = 0
  const picked = []
  const count = Math.min(maxLines, avail.length)
  for (let t = 0; t < count; t++) {
    const pos = Math.min(avail.length - 1, Math.floor((t + 0.5) * avail.length / count))
    const idx = avail[pos]
    if (picked.includes(idx)) continue
    const entryLen = String(lines[idx].length + 12)
    if (used + entryLen > budgetChars && picked.length > 0) continue
    picked.push(idx)
    used += entryLen
  }
  return picked
}

/**
 * @param {string} text rendered pwsh output
 * @param {object} cfg normalized config
 * @param {object} [route] routeOutput() result (strict modes are skipped)
 * @returns {{recognized: boolean, candidate: object|null}}
 */
export function pwshTransform(text, cfg, route) {
  if (typeof text !== 'string' || text.length === 0) return { recognized: true, candidate: null }
  if (route && route.mode === 'strict') return { recognized: true, candidate: null }
  const sections = splitPwshSections(text)
  const stdoutText = sections.stdoutText
  if (!stdoutText || stdoutText.length < Math.max(500, Math.min(Number(cfg.minChars) || 0, 1500))) {
    return { recognized: true, candidate: null }
  }
  const lines = stdoutText.split('\n')
  const n = lines.length
  if (n < 8) return { recognized: true, candidate: null }

  const textLen = text.length
  const hardBudget = Math.max(600, Number(cfg.budgetChars) || 8000)
  const adaptive = Math.floor(textLen * (Number(cfg.keepRatioMax) || 0.8)) - 420
  const target = Math.max(500, Math.min(hardBudget, adaptive))
  const maxLineChars = Number(cfg.maxLineChars) || 320

  // Head: keep exact lines (no clamp) while within the head share.
  const headBudget = Math.max(160, Math.floor(target * 0.42))
  const headLimit = Math.max(1, Math.min(Number(cfg.headLines) || 80, 80))
  const headIndices = []
  let headUsed = 0
  for (let i = 0; i < n && headIndices.length < headLimit; i++) {
    const len = lines[i].length + 1
    if (headIndices.length > 0 && headUsed + len > headBudget) break
    headIndices.push(i)
    headUsed += len
  }

  // Tail (excluding head) while within the tail share.
  const tailBudget = Math.max(100, Math.floor(target * 0.20))
  const tailLimit = Math.max(0, Math.min(Number(cfg.tailLines) || 35, 40))
  const tailIndices = []
  let tailUsed = 0
  for (let i = n - 1; i >= headIndices.length && tailIndices.length < tailLimit; i--) {
    const len = lines[i].length + 1
    if (tailIndices.length > 0 && tailUsed + len > tailBudget) break
    tailIndices.unshift(i)
    tailUsed += len
  }
  const headEnd = headIndices.length
  const tailStart = tailIndices.length > 0 ? tailIndices[0] : n
  if (headEnd >= tailStart) return { recognized: true, candidate: null }

  const middleStart = headEnd
  const middleEnd = tailStart
  const important = selectImportant(lines, middleStart, middleEnd)
  // Always preserve truncation notices even in the middle.
  for (let i = middleStart; i < middleEnd; i++) {
    if (isPwshTruncationNotice(lines[i])) important.add(i)
  }
  // Keep status/summary lines best-effort within a modest budget.
  const kept = new Set([...headIndices, ...tailIndices, ...important])
  let importantBytes = 0
  for (const i of important) importantBytes += lines[i].length + 12
  if (importantBytes > target) return { recognized: true, candidate: null }

  const statusCandidates = []
  for (let i = middleStart; i < middleEnd; i++) {
    if (kept.has(i)) continue
    if (STATUS_RE.test(lines[i])) statusCandidates.push(i)
  }
  const importantBudgetLeft = Math.max(0, Math.floor(target * 0.55) - importantBytes)
  let statusUsed = 0
  const statusPicked = []
  for (const i of statusCandidates) {
    const len = lines[i].length + 12
    if (statusUsed + len > importantBudgetLeft) continue
    statusPicked.push(i)
    statusUsed += len
    kept.add(i)
  }

  const sampleLineLimit = cfg.maxSampleLines === undefined ? 12 : Math.max(0, Number(cfg.maxSampleLines) || 0)
  const sampleBudget = Math.max(0, target - headUsed - tailUsed - importantBytes - statusUsed - 360)
  const sampleIndices = collectSampleIndices(lines, middleStart, middleEnd, kept, sampleBudget, Math.min(sampleLineLimit, 10))
  for (const i of sampleIndices) kept.add(i)

  const omittedIndices = []
  for (let i = middleStart; i < middleEnd; i++) if (!kept.has(i)) omittedIndices.push(i)
  if (omittedIndices.length === 0) return { recognized: true, candidate: null }
  const omittedStart = middleStart
  const omittedEnd = middleEnd
  const omittedText = lines.slice(omittedStart, omittedEnd).filter((_, idx) => !kept.has(omittedStart + idx)).join('\n')

  const formatEntry = (i) => 'L' + (i + 1) + ': ' + lines[i]
  const headText = headIndices.map(i => lines[i]).join('\n')
  const tailText = tailIndices.map(i => lines[i]).join('\n')
  const parts = [headText]

  const importantSorted = [...important].sort((a, b) => a - b)
  if (importantSorted.length > 0) {
    const errCount = importantSorted.filter(i => isStrongErrorLine(lines[i])).length
    const statusCount = statusPicked.length
    parts.push('[... important pwsh lines kept from omitted region (' + importantSorted.length
      + ': ' + errCount + ' error, ' + statusCount + ' status) ...]\n' + importantSorted.map(formatEntry).join('\n'))
  }
  if (statusPicked.length > 0) {
    const ordered = statusPicked.slice().sort((a, b) => a - b)
    parts.push('[... status/summary lines kept from omitted region (' + ordered.length + ') ...]\n' + ordered.map(formatEntry).join('\n'))
  }
  if (sampleIndices.length > 0) {
    const ordered = sampleIndices.slice().sort((a, b) => a - b)
    parts.push('[... middle samples (' + ordered.length + ' of ' + omittedIndices.length + ' omitted lines; not exhaustive) ...]\n'
      + ordered.map(formatEntry).join('\n'))
  }
  const omittedLines = omittedEnd - omittedStart
  parts.push('[... omitted L' + (omittedStart + 1) + '-L' + omittedEnd + ' (' + omittedLines + ' lines / ' + omittedText.length + ' chars); full original locator is in the header ...]')
  if (tailText) parts.push(tailText)

  const compressedStdout = parts.join('\n\n')
  let body = compressedStdout
  if (sections.stderrIndex >= 0) {
    body = compressedStdout + sections.separator + sections.stderrSection
  }
  body += sections.markerSuffix
  if (body.length >= text.length) return { recognized: true, candidate: null }
  const strongErrorLinesTotal = lines.filter(l => isStrongErrorLine(l)).length
  return {
    recognized: true,
    candidate: {
      body,
      kind: 'pwsh-window',
      lossiness: 'lossy_truncation',
      strategy: 'pwsh-shell-window',
      tool: 'pwsh',
      details: {
        mode: 'pwsh',
        strategy: 'pwsh-window',
        omittedStartLine: omittedStart + 1,
        omittedEndLine: omittedEnd,
        omittedLines,
        omittedChars: omittedText.length,
        keptErrorLines: importantSorted.filter(i => isStrongErrorLine(lines[i])).length,
        keptStatusLines: statusPicked.length,
        keptImportantLines: importantSorted.length,
        keptSampleLines: sampleIndices.length,
        errorLinesTotal: strongErrorLinesTotal,
        errorLinesDropped: 0,
        stderrPreserved: sections.stderrIndex >= 0,
        markerSuffixPreserved: sections.markerSuffix.length > 0
      }
    }
  }
}

