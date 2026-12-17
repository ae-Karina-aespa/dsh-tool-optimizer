/**
 * Window transforms for log/text outputs.
 * Head + tail are kept, important lines (errors with context, status/exit/
 * summary lines, weak error hints) are recovered, and an equidistant sample of
 * the omitted middle is included. Every marker names the exact omitted line
 * range in the ORIGINAL text so the spill file can be read back precisely.
 */

const STRONG_ERROR_RE = /(?:\b(?:ERROR|FATAL|CRITICAL|PANIC|SEVERE)\b|\bTraceback \(most recent call last\)|(?:^|\s)(?:Error|Exception|FAILED|FAIL|AssertionError|TypeError|SyntaxError|ReferenceError|RangeError):|\b(?:错误|失败|异常|报错|超时|拒绝)\b)/
const ERROR_CONTEXT_RE = /^\s*(?:at\s+\S|Caused by:|During handling of|The above exception|File "|\s*\^+\s*$)/
const STATUS_RE = /(?:\bexit(?:ed)?(?:\s+code)?|\bstatus(?:\s+code)?|\breturncode\b|\breturn code\b|\bresult\b|\bsummary\b|\bconclusion\b|\bpassed\b|\bfailed\b|\bwritten\b|\bsaved\b|\bcreated\b|\bdeleted\b|\bcompleted?\b)\s*[:=]/i
const ERROR_RE = /(?:\berror\b|\b(?:fail|failed|failure|exception|fatal|panic|traceback|timeout|timed out|denied|refused|segfault|assert(?:ion)?|not found|no such file)\b|错误|失败|异常|超时|拒绝|报错)/i
const HEADING_RE = /^(?:#{1,6}\s+\S|\s*(?:\d+(?:\.\d+)*|[IVXLC]+)[.)]\s+\S|\[[A-Za-z][\w .:/-]{0,40}\][ \t]*\S)/

export function isStrongErrorLine(line) {
  return typeof line === 'string' && STRONG_ERROR_RE.test(line)
}

export function countStrongErrorLines(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  let n = 0
  for (const line of text.split('\n')) if (STRONG_ERROR_RE.test(line)) n++
  return n
}

/** Line-numbered outline for long outputs so omitted regions are addressable. */
export function buildSectionIndex(lines, maxItems = 16) {
  const out = []
  if (!Array.isArray(lines)) return out
  for (let i = 0; i < lines.length && out.length < maxItems; i++) {
    const raw = lines[i].trim()
    if (!raw || raw.length > 180) continue
    if (HEADING_RE.test(raw)) out.push({ line: i + 1, title: raw.slice(0, 64) })
  }
  return out
}

function clampLine(line, maxChars) {
  if (line.length <= maxChars) return line
  return line.slice(0, maxChars) + ' ...[+' + (line.length - maxChars) + ' chars]'
}

function collectImportantLines(text, baseLine, budgetChars, maxLines, maxLineChars) {
  var lines = text.split('\n')
  var strong = []
  var status = []
  var weak = []
  var seen = new Set()
  for (var i = 0; i < lines.length; i++) {
    var raw = lines[i]
    if (!raw.trim()) continue
    if (STRONG_ERROR_RE.test(raw)) {
      var start = Math.max(0, i - 1)
      var js = []
      for (var j = start; j < Math.min(lines.length, i + 4); j++) {
        if (j < i && j < i - 1) continue
        if (j > i && !ERROR_CONTEXT_RE.test(lines[j])) break
        js.push(j)
      }
      // Primary error line first: it gets the error budget before context lines.
      js.sort(function (a, b) { return a === i ? -1 : (b === i ? 1 : a - b) })
      for (var q = 0; q < js.length; q++) {
        var jj = js[q]
        if (seen.has(jj)) continue
        seen.add(jj)
        strong.push({ i: jj, entry: 'L' + (baseLine + jj) + ': ' + clampLine(lines[jj].trim(), maxLineChars), strong: STRONG_ERROR_RE.test(lines[jj]) })
      }
    } else if (STATUS_RE.test(raw)) {
      if (!seen.has(i)) { seen.add(i); status.push({ i: i, entry: 'L' + (baseLine + i) + ': ' + clampLine(raw.trim(), maxLineChars), strong: false }) }
    } else if (ERROR_RE.test(raw)) {
      if (!seen.has(i)) { seen.add(i); weak.push({ i: i, entry: 'L' + (baseLine + i) + ': ' + clampLine(raw.trim(), maxLineChars), strong: false }) }
    }
  }
  var picked = []
  var used = 0
  function take(list, kind) {
    for (var k = 0; k < list.length; k++) {
      if (picked.length >= maxLines) return
      if (used + list[k].entry.length + 1 > budgetChars) continue
      picked.push({ i: list[k].i, kind: kind, entry: list[k].entry, strong: list[k].strong === true })
      used += list[k].entry.length + 1
    }
  }
  take(strong, 'error')
  take(status, 'status')
  take(weak, 'weak-error')
  picked.sort(function (a, b) { return a.i - b.i })
  return {
    lines: picked.map(function (p) { return p.entry }),
    indices: new Set(picked.map(function (p) { return p.i })),
    errorCount: picked.filter(function (p) { return p.kind === 'error' || p.kind === 'weak-error' }).length,
    strongErrorsPicked: picked.filter(function (p) { return p.strong === true }).length,
    statusCount: picked.filter(function (p) { return p.kind === 'status' }).length,
    used: used
  }
}

function collectSampleLines(lines, start, end, skipIndices, budgetChars, maxLines, maxLineChars) {
  var avail = []
  for (var i = start; i < end; i++) {
    if (!skipIndices.has(i) && lines[i].trim()) avail.push(i)
  }
  if (avail.length === 0 || maxLines <= 0) return { lines: [], used: 0 }
  var k = Math.min(maxLines, avail.length)
  var picked = []
  var used = 0
  for (var t = 0; t < k; t++) {
    var pos = Math.min(avail.length - 1, Math.floor((t + 0.5) * avail.length / k))
    var idx = avail[pos]
    if (picked.some(function (p) { return p.i === idx })) continue
    var entry = 'L' + (idx + 1) + ': ' + clampLine(lines[idx].trim(), maxLineChars)
    if (used + entry.length + 1 > budgetChars && picked.length > 0) continue
    picked.push({ i: idx, entry: entry })
    used += entry.length + 1
  }
  return { lines: picked.map(function (p) { return p.entry }), used: used }
}

function countNewlines(s) {
  var n = 0
  for (var i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++
  return n
}

function safeEndSlice(text, len) {
  if (len >= text.length) return text
  var cut = len
  var code = text.charCodeAt(cut - 1)
  if (code >= 0xD800 && code <= 0xDBFF) cut--
  return text.slice(0, cut)
}

function safeStartSlice(text, start) {
  if (start <= 0) return text
  var cut = start
  var code = text.charCodeAt(cut)
  if (code >= 0xDC00 && code <= 0xDFFF) cut++
  return text.slice(cut)
}

export function windowText(text, cfg, mode) {
  var lines = text.split('\n')
  var n = lines.length
  if (n <= 2) return windowChars(text, cfg)
  var budget = Math.max(600, cfg.budgetChars)
  var markerReserve = 280
  var inner = Math.max(300, budget - markerReserve)
  var headBudget = Math.floor(inner * 0.50)
  var tailBudget = Math.floor(inner * 0.22)
  var errBudget = Math.max(80, Math.floor(inner * 0.16))
  var sampleBudget = Math.max(0, inner - headBudget - tailBudget - errBudget)

  var head = []
  var headUsed = 0
  for (var i = 0; i < n && head.length < cfg.headLines; i++) {
    var line = clampLine(lines[i], cfg.maxLineChars)
    if (head.length > 0 && headUsed + line.length + 1 > headBudget) break
    head.push(line)
    headUsed += line.length + 1
  }
  var tail = []
  var tailUsed = 0
  if (cfg.tailLines > 0) {
    for (var t = n - 1; t >= head.length && tail.length < cfg.tailLines; t--) {
      var tline = clampLine(lines[t], cfg.maxLineChars)
      if (tail.length > 0 && tailUsed + tline.length + 1 > tailBudget) break
      tail.unshift(tline)
      tailUsed += tline.length + 1
    }
  }
  var omittedStart = head.length
  var omittedEnd = n - tail.length
  var omittedLines = omittedEnd - omittedStart
  if (omittedLines <= 0) return null
  var omittedText = lines.slice(omittedStart, omittedEnd).join('\n')
  var important = collectImportantLines(omittedText, omittedStart + 1, errBudget, cfg.maxErrorLines, cfg.maxLineChars)
  var errorLinesTotal = countStrongErrorLines(text)
  var errorLinesDropped = Math.max(0, countStrongErrorLines(omittedText) - important.strongErrorsPicked)
  var sampleLimit = cfg.maxSampleLines === undefined ? 12 : Math.max(0, Number(cfg.maxSampleLines) || 0)
  var sampleLines = collectSampleLines(lines, omittedStart, omittedEnd, important.indices, sampleBudget, sampleLimit, cfg.maxLineChars)

  var parts = [head.join('\n')]
  if (important.lines.length > 0) {
    parts.push('[... important lines kept from omitted region (' + important.lines.length
      + ': ' + important.errorCount + ' error, ' + important.statusCount + ' status) ...]\n' + important.lines.join('\n'))
  }
  if (errorLinesDropped > 0) {
    parts.push('[... ' + errorLinesDropped + ' strong error line(s) in the omitted region were not kept (maxErrorLines='
      + cfg.maxErrorLines + '); use optimizer_expand with pattern/offset to read them ...]')
  }
  if (sampleLines.lines.length > 0) {
    parts.push('[... middle samples (' + sampleLines.lines.length + ' of ' + omittedLines + ' omitted lines; not exhaustive) ...]\n' + sampleLines.lines.join('\n'))
  }
  parts.push('[... omitted L' + (omittedStart + 1) + '-L' + omittedEnd + ' (' + omittedLines + ' lines / ' + omittedText.length + ' chars); full original locator is in the header ...]')
  if (tail.length > 0) parts.push(tail.join('\n'))
  var indexThreshold = cfg.indexThresholdChars === undefined ? 6000 : Number(cfg.indexThresholdChars) || 0
  var sectionIndex = (cfg.sectionIndex !== false && text.length >= indexThreshold)
    ? buildSectionIndex(lines, 16)
    : []
  return {
    body: parts.join('\n\n'),
    omittedLines: omittedLines,
    omittedChars: omittedText.length,
    omittedStartLine: omittedStart + 1,
    omittedEndLine: omittedEnd,
    keptErrorLines: important.errorCount,
    keptStatusLines: important.statusCount,
    keptImportantLines: important.lines.length,
    keptSampleLines: sampleLines.lines.length,
    errorLinesTotal: errorLinesTotal,
    errorLinesDropped: errorLinesDropped,
    ...(sectionIndex.length > 0 ? { sectionIndex: sectionIndex } : {}),
    strategy: mode || 'log'
  }
}

export function windowChars(text, cfg) {
  var budget = Math.max(600, cfg.budgetChars)
  var inner = Math.max(300, budget - 300)
  if (text.length <= inner) return null
  var headLen = Math.floor(inner * 0.58)
  var tailLen = Math.floor(inner * 0.30)
  var errBudget = Math.max(120, inner - headLen - tailLen)
  var head = safeEndSlice(text, headLen)
  var tail = safeStartSlice(text, text.length - tailLen)
  var omitted = text.slice(head.length, text.length - tail.length)
  var baseLine = countNewlines(head) + 1
  var important = collectImportantLines(omitted, baseLine, errBudget, Math.min(cfg.maxErrorLines, 8), cfg.maxLineChars)
  var parts = [head]
  if (important.lines.length > 0) {
    parts.push('[... important lines kept from omitted region (' + important.lines.length + ') ...]\n' + important.lines.join('\n'))
  }
  parts.push('[... omitted chars ' + (head.length + 1) + '-' + (text.length - tail.length) + ' (' + omitted.length + ' chars) ...]')
  parts.push(tail)
  return {
    body: parts.join('\n\n'),
    omittedLines: countNewlines(omitted),
    omittedChars: omitted.length,
    omittedStartLine: baseLine,
    omittedEndLine: baseLine + countNewlines(omitted),
    keptErrorLines: important.errorCount,
    keptStatusLines: important.statusCount,
    keptImportantLines: important.lines.length,
    keptSampleLines: 0,
    strategy: 'chars'
  }
}
