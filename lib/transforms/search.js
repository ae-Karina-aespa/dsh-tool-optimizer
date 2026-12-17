/**
 * Ranked search-result window (0.5.0).
 * Search results are ordered by relevance, so the first blocks are kept
 * intact within budget; a couple of lines from the next omitted results are
 * sampled and the omitted line range is named for on-demand readback.
 */

const RESULT_START_RE = /^\s*(?:\d+[.)]\s+\S|\[\d+\]\s+\S|#{1,4}\s+\S)/

function clampLine(line, maxChars) {
  if (line.length <= maxChars) return line
  return line.slice(0, maxChars) + ' ...[+' + (line.length - maxChars) + ' chars]'
}

export function searchWindow(text, cfg) {
  if (typeof text !== 'string') return null
  const lines = text.split('\n')
  const n = lines.length
  if (n < 8) return null
  const starts = []
  for (let i = 0; i < n; i++) if (RESULT_START_RE.test(lines[i])) starts.push(i)
  if (starts.length < 2) return null
  const blocks = []
  for (let k = 0; k < starts.length; k++) {
    blocks.push({ start: starts[k], end: k + 1 < starts.length ? starts[k + 1] : n })
  }
  const preambleEnd = starts[0] > 0 ? starts[0] : 0
  const topN = Math.max(1, Math.min(blocks.length, Number(cfg.searchTopResults) || 5))
  const budget = Math.max(600, Number(cfg.budgetChars) || 8000)
  const inner = Math.max(300, budget - 320)
  const previewBudget = Math.floor(inner * 0.62)
  const sampleBudget = Math.max(0, inner - previewBudget)
  const maxLineChars = Number(cfg.maxLineChars) || 300

  const parts = []
  if (preambleEnd > 0) parts.push(lines.slice(0, preambleEnd).join('\n'))
  const headParts = []
  let used = 0
  let kept = 0
  for (let b = 0; b < topN; b++) {
    const blk = blocks[b]
    const blockText = lines.slice(blk.start, blk.end).map(l => clampLine(l, maxLineChars)).join('\n')
    if (kept > 0 && used + blockText.length + 1 > previewBudget) break
    headParts.push(blockText)
    used += blockText.length + 1
    kept++
  }
  parts.push('[... search top results (rank order kept; ' + kept + ' of ' + blocks.length + ') ...]\n' + headParts.join('\n'))
  if (kept >= blocks.length) return null

  const omittedStartBlock = kept
  const omittedStartLine = blocks[omittedStartBlock].start
  const omittedEndLine = n - 1
  const omittedText = lines.slice(omittedStartLine).join('\n')

  const sample = []
  let sUsed = 0
  const sampleLimit = Math.min(2, blocks.length - omittedStartBlock)
  for (let b = omittedStartBlock; b < blocks.length && sample.length < sampleLimit * 2; b++) {
    const blk = blocks[b]
    for (let i = blk.start; i < blk.end && i < blk.start + 2 && sample.length < sampleLimit * 2; i++) {
      if (!lines[i].trim()) continue
      const entry = 'L' + (i + 1) + ': ' + clampLine(lines[i].trim(), maxLineChars)
      if (sUsed + entry.length + 1 > sampleBudget && sample.length > 0) continue
      sample.push(entry)
      sUsed += entry.length + 1
    }
  }
  if (sample.length > 0) {
    parts.push('[... search sample (next omitted results, up to 2 lines each) ...]\n' + sample.join('\n'))
  }
  parts.push('[... omitted L' + (omittedStartLine + 1) + '-L' + omittedEndLine + ' ('
    + (blocks.length - omittedStartBlock) + ' results / ' + omittedText.length
    + ' chars); full original locator is in the header ...]')

  return {
    body: parts.join('\n\n'),
    omittedLines: omittedEndLine - omittedStartLine + 1,
    omittedChars: omittedText.length,
    omittedStartLine: omittedStartLine + 1,
    omittedEndLine,
    keptErrorLines: 0,
    keptStatusLines: 0,
    keptImportantLines: 0,
    keptSampleLines: sample.length,
    strategy: 'search',
    topResultsKept: kept,
    totalResults: blocks.length
  }
}
