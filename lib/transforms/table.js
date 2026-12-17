/**
 * Structure-aware table window for delimited text (TSV / pipe / CSV).
 * Keeps header + head rows + equidistant sample rows with original line
 * numbers + tail rows. Deliberately conservative: only applies when a clear
 * consistent delimiter table is detected; lossy truncation is explicit.
 */

import { countStrongErrorLines } from './window.js'

function clampLine(line, maxChars) {
  if (line.length <= maxChars) return line
  return line.slice(0, maxChars) + ' ...[+' + (line.length - maxChars) + ' chars]'
}

export function detectDelimitedTable(text) {
  if (typeof text !== 'string') return null
  const all = text.split('\n')
  const rows = []
  for (let i = 0; i < all.length && rows.length < 240; i++) {
    if (all[i].trim().length > 0) rows.push({ index: i, line: all[i] })
  }
  if (rows.length < 5) return null
  for (const delimiter of ['\t', '|', ',']) {
    const counts = new Map()
    for (const r of rows) {
      let count = 0
      for (let i = 0; i < r.line.length; i++) if (r.line[i] === delimiter) count++
      counts.set(count, (counts.get(count) || 0) + 1)
    }
    let mode = 0
    let modeCount = 0
    for (const [count, seen] of counts) {
      if (count > mode && seen > modeCount) { mode = count; modeCount = seen }
    }
    if (mode < 2 || modeCount < 5) continue
    if (modeCount / rows.length < 0.8) continue
    return { delimiter, columns: mode + 1, matchingRows: modeCount, sampledRows: rows.length }
  }
  return null
}

export function tableWindow(text, cfg) {
  const table = detectDelimitedTable(text)
  if (!table) return null
  const lines = text.split('\n')
  const n = lines.length
  if (n < 6) return null
  const budget = Math.max(600, cfg.budgetChars)
  const inner = Math.max(300, budget - 280)
  const headBudget = Math.floor(inner * 0.50)
  const tailBudget = Math.floor(inner * 0.22)
  const sampleBudget = Math.max(0, inner - headBudget - tailBudget)
  const maxLineChars = cfg.maxLineChars
  const headRows = Math.max(3, Math.min(15, Math.floor((Number(cfg.headLines) || 80) / 6)))
  const tailRows = Math.max(2, Math.min(8, Math.floor((Number(cfg.tailLines) || 35) / 5)))
  const sampleLimit = cfg.maxSampleLines === undefined ? 12 : Math.max(0, Number(cfg.maxSampleLines) || 0)

  const head = []
  let headUsed = 0
  for (let i = 0; i < n && head.length < headRows; i++) {
    const line = clampLine(lines[i], maxLineChars)
    if (head.length > 0 && headUsed + line.length + 1 > headBudget) break
    head.push(line); headUsed += line.length + 1
  }
  const tail = []
  let tailUsed = 0
  for (let i = n - 1; i >= head.length && tail.length < tailRows; i--) {
    const line = clampLine(lines[i], maxLineChars)
    if (tail.length > 0 && tailUsed + line.length + 1 > tailBudget) break
    tail.unshift(line); tailUsed += line.length + 1
  }
  const omittedStart = head.length
  const omittedEnd = n - tail.length
  const omittedRows = omittedEnd - omittedStart
  if (omittedRows <= 0) return null
  const omittedText = lines.slice(omittedStart, omittedEnd).join('\n')

  const avail = []
  for (let i = omittedStart; i < omittedEnd; i++) if (lines[i].trim()) avail.push(i)
  const sample = []
  const k = Math.min(sampleLimit, avail.length)
  let sampleUsed = 0
  const used = new Set()
  for (let t = 0; t < k; t++) {
    const pos = Math.min(avail.length - 1, Math.floor((t + 0.5) * avail.length / k))
    const idx = avail[pos]
    if (used.has(idx)) continue
    const entry = 'L' + (idx + 1) + ': ' + clampLine(lines[idx].trim(), maxLineChars)
    if (sampleUsed + entry.length + 1 > sampleBudget && sample.length > 0) continue
    used.add(idx); sample.push(entry); sampleUsed += entry.length + 1
  }

  const parts = [head.join('\n')]
  if (sample.length > 0) {
    parts.push('[... table row samples (' + sample.length + ' of ' + omittedRows + ' omitted rows; original L numbers) ...]\n' + sample.join('\n'))
  }
  parts.push('[... omitted L' + (omittedStart + 1) + '-L' + omittedEnd + ' (' + omittedRows + ' rows / ' + omittedText.length + ' chars); table=' + table.columns + ' columns; full original locator is in the header ...]')
  parts.push(tail.join('\n'))
  return {
    body: parts.join('\n\n'),
    omittedLines: omittedRows,
    omittedChars: omittedText.length,
    omittedStartLine: omittedStart + 1,
    omittedEndLine: omittedEnd,
    keptErrorLines: 0,
    keptStatusLines: 0,
    keptImportantLines: 0,
    keptSampleLines: sample.length,
    tableColumns: table.columns,
    delimiter: table.delimiter,
    errorLinesDropped: countStrongErrorLines(omittedText),
    strategy: 'table'
  }
}
