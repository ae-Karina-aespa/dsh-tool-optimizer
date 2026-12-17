/**
 * Quality protection layer (0.5.0).
 *
 * The biggest risk of output compression is not saving too little — it is
 * silently dropping something the agent needs. Before any candidate replaces
 * a tool result, validateCandidate() checks:
 *   - lossless JSON transforms really are lossless (field coverage / exact min)
 *   - omission markers name an in-range line span and appear in the body
 *   - strong error lines are either kept or explicitly accounted for
 *   - by default a dropped strong error line rejects the candidate (fallback)
 *
 * strictMode / strictTools handling lives in the optimizer handler: those
 * tools only receive lossless rewrites and no dedupe.
 */

import { stripJsonWhitespace } from './transforms/json.js'
import { isStrongErrorLine } from './transforms/window.js'
import { splitPwshSections, isPwshTruncationNotice } from './transforms/pwsh.js'

function verifyJsonTable(originalText, body) {
  const issues = []
  let parsed
  try { parsed = JSON.parse(originalText.trim()) } catch { return { ok: false, issues: ['json-parse-failed'] } }
  if (!Array.isArray(parsed)) return { ok: false, issues: ['json-table-non-array'] }
  const lines = body.split('\n')
  const m = /^#json-table lossless: (\d+) rows; columns\((\d+)\): (.*?); each row/.exec(lines[0] || '')
  if (!m) return { ok: false, issues: ['json-table-header-missing'] }
  const rows = Number(m[1])
  const cols = Number(m[2])
  const headerCols = m[3].split(' | ')
  if (rows !== parsed.length) issues.push('json-table-row-count')
  if (headerCols.length !== cols) issues.push('json-table-col-count')
  if (lines.length - 1 !== rows) issues.push('json-table-lines')
  const expected = new Set()
  for (const row of parsed) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { ok: false, issues: ['json-table-row-shape'] }
    for (const key of Object.keys(row)) expected.add(key)
  }
  for (const key of expected) {
    if (!headerCols.includes(key)) issues.push('json-table-missing-col:' + key)
  }
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split('\t')
    if (cells.length < cols) { issues.push('json-table-cell-count'); continue }
    for (const cell of cells) {
      try { JSON.parse(cell) } catch { issues.push('json-table-bad-cell'); break }
    }
  }
  return { ok: issues.length === 0, issues }
}

function missingStrongErrorLines(originalText, candidateBody) {
  const unique = new Set()
  for (const line of originalText.split('\n')) {
    const trimmed = line.trim()
    if (trimmed && isStrongErrorLine(trimmed)) unique.add(trimmed)
  }
  let missing = 0
  for (const line of unique) {
    // Windowed lines are clamped; match on an 80-char prefix to tolerate that.
    const probe = line.slice(0, 80)
    if (!candidateBody.includes(probe)) missing++
  }
  return missing
}

function verifyPwshCandidate(originalText, body) {
  const issues = []
  const sections = splitPwshSections(originalText)
  if (sections.markerSuffix && !body.endsWith(sections.markerSuffix)) issues.push('pwsh-status-marker-changed')
  if (sections.stderrIndex >= 0 && !body.includes(sections.stderrSection)) issues.push('pwsh-stderr-missing')
  for (const line of originalText.split('\n')) {
    if (isPwshTruncationNotice(line) && !body.includes(line.trim())) issues.push('pwsh-truncation-notice-missing')
  }
  return issues
}

function verifyGrepCandidate(originalText, body) {
  const issues = []
  const lines = originalText.split('\n')
  const header = lines[0]
  if (header && !body.startsWith(header + '\n')) issues.push('grep-header-changed')
  const originalSet = new Set(lines)
  const pathSet = new Set()
  for (let i = 2; i < lines.length; i++) {
    const line = lines[i]
    if (!line || line.startsWith('Line ') || /^\((?:Full grep result stored at:|The complete result could not be saved;)/.test(line)) continue
    pathSet.add(line)
  }
  for (const line of body.split('\n')) {
    if (!line || line.startsWith('[...') || line.startsWith('Found ') || line === '' || line.startsWith('(')) continue
    if (/^Line \d+: /.test(line)) {
      if (!originalSet.has(line)) issues.push('grep-match-line-mutated')
    } else if (!pathSet.has(line)) {
      issues.push('grep-path-mutated')
    }
  }
  for (let i = lines.length - 1; i >= 2; i--) {
    const line = lines[i]
    if (/^\((?:Full grep result stored at:|The complete result could not be saved;)/.test(line) && line.endsWith(')')) {
      if (!body.includes(line)) issues.push('grep-footer-missing')
      break
    }
  }
  return issues
}

function verifyGlobCandidate(originalText, body) {
  const issues = []
  const lines = originalText.split('\n')
  let footer = ''
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\(Showing \d+ of \d+ paths.*\)$/.test(lines[i])) { footer = lines[i]; break }
  }
  if (footer && !body.includes(footer)) issues.push('glob-footer-missing')
  const pathSet = new Set(lines.filter(l => l && !/^\(Showing \d+ of \d+ paths.*\)$/.test(l)))
  let lastIdx = -1
  const origList = lines.filter(l => l && !/^\(Showing \d+ of \d+ paths.*\)$/.test(l))
  for (const line of body.split('\n')) {
    if (!line || line.startsWith('[...')) continue
    if (line === footer) continue
    if (!pathSet.has(line)) { issues.push('glob-path-mutated'); continue }
    const idx = origList.indexOf(line, lastIdx + 1)
    if (idx < 0) issues.push('glob-path-order-changed')
    else lastIdx = idx
  }
  return issues
}

export function validateCandidate(originalText, cand, cfg, _route) {
  const issues = []
  if (!cand || typeof cand.body !== 'string' || cand.body.length === 0) {
    return { ok: false, issues: ['empty-body'], missingErrors: 0, allowedDropped: 0 }
  }
  if (cand.body.length >= originalText.length) issues.push('not-smaller')
  const details = cand.details && typeof cand.details === 'object' ? cand.details : {}

  if (cand.lossiness === 'lossless') {
    if (cand.kind === 'json-min') {
      if (cand.body !== stripJsonWhitespace(originalText.trim())) issues.push('json-min-mismatch')
    } else if (cand.kind === 'json-table') {
      const check = verifyJsonTable(originalText, cand.body)
      if (!check.ok) issues.push(...check.issues)
    }
  }

  const totalLines = originalText.split('\n').length
  if (details.omittedStartLine !== undefined) {
    if (!(details.omittedStartLine >= 1 && details.omittedEndLine >= details.omittedStartLine && details.omittedEndLine <= totalLines)) {
      issues.push('bad-omitted-range')
    }
    const marker = '[... omitted L' + details.omittedStartLine + '-L' + details.omittedEndLine
    if (!cand.body.includes(marker) && !cand.body.includes('[... omitted chars')) issues.push('missing-omission-marker')
  }

  const missingErrors = missingStrongErrorLines(originalText, cand.body)
  const allowedDropped = Number(details.errorLinesDropped) || 0
  if (missingErrors > allowedDropped) issues.push('unaccounted-dropped-errors')
  if (cand.lossiness !== 'lossless' && allowedDropped > 0) {
    if (!/strong error line\(s\)/.test(cand.body)) issues.push('dropped-errors-unmarked')
    if (!(cfg && cfg.allowOmittedErrors === true)) issues.push('dropped-errors')
  }
  if (cand.tool === 'pwsh') issues.push(...verifyPwshCandidate(originalText, cand.body))
  else if (cand.tool === 'grep') issues.push(...verifyGrepCandidate(originalText, cand.body))
  else if (cand.tool === 'glob') issues.push(...verifyGlobCandidate(originalText, cand.body))
  return { ok: issues.length === 0, issues, missingErrors, allowedDropped }
}
