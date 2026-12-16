/**
 * Pure text optimizations for the dsh-tool-optimizer plugin.
 * No I/O, no network, no host imports.
 */

const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g

// Strong failure signals are kept first so noisy matches (source code that
// merely mentions "error") cannot crowd real failures out of the error budget.
const STRONG_ERROR_RE = /(?:\b(?:ERROR|FATAL|CRITICAL|PANIC|SEVERE)\b|\bTraceback \(most recent call last\)|(?:^|\s)(?:Error|Exception|FAILED|FAIL|AssertionError|TypeError|SyntaxError|ReferenceError|RangeError):|\b(?:错误|失败|异常|报错|超时|拒绝)\b)/
const ERROR_CONTEXT_RE = /^\s*(?:at\s+\S|Caused by:|During handling of|The above exception|File "|\s*\^+\s*$)/i
// Broader failure-like matches fill remaining error budget after strong ones.
const ERROR_RE = /(?:\berror\b|\b(?:fail|failed|failure|exception|fatal|panic|traceback|timeout|timed out|denied|refused|segfault|assert(?:ion)?|not found|no such file)\b|错误|失败|异常|超时|拒绝|报错)/i

export function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8')
}

/** Cheap relative token estimate: CJK ~0.9 tok/char, ASCII ~0.28 tok/char. */
export function estimateTokens(text) {
  if (!text) return 0
  var ascii = 0
  var other = 0
  for (var i = 0; i < text.length; i++) {
    var code = text.charCodeAt(i)
    if (code < 128) ascii++
    else other++
  }
  return Math.ceil(ascii / 3.6 + other * 0.9)
}

/** Flatten a content-block array only when every block is plain text. */
export function flattenPlainText(content) {
  if (!Array.isArray(content)) return undefined
  var out = ''
  for (var i = 0; i < content.length; i++) {
    var block = content[i]
    if (!block || block.type !== 'text' || typeof block.text !== 'string') return undefined
    out += block.text
  }
  return out
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    try { return JSON.stringify(value) ?? 'null' } catch { return String(value) }
  }
  if (Array.isArray(value)) {
    return '[' + value.map(stableStringify).join(',') + ']'
  }
  var keys = Object.keys(value).sort()
  return '{' + keys.map(function (k) {
    return JSON.stringify(k) + ':' + stableStringify(value[k])
  }).join(',') + '}'
}

function clampLine(line, maxChars) {
  if (line.length <= maxChars) return line
  return line.slice(0, maxChars) + ' ...[+' + (line.length - maxChars) + ' chars]'
}

/** Strip ANSI/CR noise, collapse blank runs, fold long runs of identical lines. */
export function denoise(text) {
  var s = text.replace(ANSI_RE, '')
  if (s.indexOf('\r') !== -1) {
    var raw = s.split('\n')
    for (var i = 0; i < raw.length; i++) {
      if (raw[i].indexOf('\r') !== -1) {
        var parts = raw[i].split('\r').filter(function (p) { return p.length > 0 })
        raw[i] = parts.length > 0 ? parts[parts.length - 1] : ''
      }
    }
    s = raw.join('\n')
  }
  s = s.replace(/\n[ \t]*\n(?:[ \t]*\n){2,}/g, '\n\n')
  var lines = s.split('\n')
  var out = []
  var folded = 0
  for (var j = 0; j < lines.length;) {
    var k = j + 1
    while (k < lines.length && lines[k] === lines[j]) k++
    var run = k - j
    var line = lines[j]
    if (run >= 4 && line.trim().length >= 12) {
      out.push(line)
      out.push('[... previous line repeated ' + (run - 1) + ' more times]')
      folded += run - 1
    } else {
      for (var m = 0; m < run; m++) out.push(line)
    }
    j = k
  }
  s = out.join('\n')
  return { text: s, folded: folded, changed: s !== text }
}

/** Lossless JSON-literal table for a uniform array of plain objects. */
export function jsonTable(rows) {
  if (!Array.isArray(rows) || rows.length < 12 || rows.length > 5000) return null
  var cols = []
  var seen = new Set()
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i]
    if (row === null || typeof row !== 'object' || Array.isArray(row)) return null
    var keys = Object.keys(row)
    for (var j = 0; j < keys.length; j++) {
      var key = keys[j]
      if (!seen.has(key)) {
        if (cols.length >= 40) return null
        seen.add(key)
        cols.push(key)
      }
    }
  }
  if (cols.length === 0) return null
  var header = '#json-table lossless: ' + rows.length + ' rows; columns(' + cols.length + '): ' + cols.join(' | ')
    + '; each row is TAB-separated JSON values in column order (missing = null)'
  var out = [header]
  for (var r = 0; r < rows.length; r++) {
    var current = rows[r]
    out.push(cols.map(function (c) {
      return JSON.stringify(current[c] === undefined ? null : current[c])
    }).join('\t'))
  }
  return out.join('\n')
}

export function tryJsonCompact(text, cfg) {
  var t = text.trim()
  if (t.length < 40 || t.length > 1500000) return null
  var first = t[0]
  var last = t[t.length - 1]
  if ((first !== '{' && first !== '[') || (last !== '}' && last !== ']')) return null
  var obj
  try { obj = JSON.parse(t) } catch { return null }
  var minified = JSON.stringify(obj)
  var best = { text: minified, kind: 'json-min', lossless: true }
  if (cfg.jsonTable !== false && Array.isArray(obj) && obj.length >= 12) {
    var table = jsonTable(obj)
    if (table && table.length < best.text.length) {
      best = { text: table, kind: 'json-table', lossless: true }
    }
  }
  return best
}

function countNewlines(s) {
  var n = 0
  for (var i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++
  return n
}

function collectErrorLines(text, baseLine, lineOffset, budgetChars, maxLines, maxLineChars) {
  var lines = text.split('\n')
  var strong = []
  var weak = []
  var seen = new Set()
  for (var i = 0; i < lines.length; i++) {
    var raw = lines[i]
    if (!raw.trim()) continue
    if (STRONG_ERROR_RE.test(raw)) {
      for (var j = i; j < Math.min(lines.length, i + 3); j++) {
        if (j > i && !ERROR_CONTEXT_RE.test(lines[j])) break
        if (seen.has(j)) continue
        seen.add(j)
        strong.push({ i: j, entry: 'L' + (baseLine + j) + ': ' + clampLine(lines[j].trim(), maxLineChars) })
      }
    } else if (ERROR_RE.test(raw)) {
      if (!seen.has(i)) weak.push({ i: i, entry: 'L' + (baseLine + i) + ': ' + clampLine(raw.trim(), maxLineChars) })
    }
  }
  var picked = []
  var used = 0
  function take(list) {
    for (var k = 0; k < list.length; k++) {
      if (picked.length >= maxLines) return
      if (used + list[k].entry.length + 1 > budgetChars) continue
      picked.push(list[k])
      used += list[k].entry.length + 1
    }
  }
  take(strong)
  take(weak)
  picked.sort(function (a, b) { return a.i - b.i })
  return { lines: picked.map(function (p) { return p.entry }), used: used }
}

function windowLines(text, cfg) {
  var lines = text.split('\n')
  var n = lines.length
  var budget = Math.max(600, cfg.budgetChars)
  var markerReserve = 220
  var inner = Math.max(300, budget - markerReserve)
  var headBudget = Math.floor(inner * 0.58)
  var tailBudget = Math.floor(inner * 0.30)
  var errBudget = Math.max(120, inner - headBudget - tailBudget)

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
  var omittedLines = n - head.length - tail.length
  if (omittedLines <= 0) return null
  var omittedStart = head.length
  var omittedEnd = n - tail.length
  var omittedText = lines.slice(omittedStart, omittedEnd).join('\n')
  var errs = collectErrorLines(omittedText, omittedStart + 1, 0, errBudget, cfg.maxErrorLines, cfg.maxLineChars)
  var parts = [head.join('\n')]
  if (errs.lines.length > 0) {
    parts.push('[... error-like lines kept from omitted region (' + errs.lines.length + ') ...]\n' + errs.lines.join('\n'))
  }
  parts.push('[... ' + omittedLines + ' lines / ' + omittedText.length + ' chars omitted ...]')
  if (tail.length > 0) parts.push(tail.join('\n'))
  return {
    body: parts.join('\n\n'),
    omittedLines: omittedLines,
    omittedChars: omittedText.length,
    keptErrorLines: errs.lines.length
  }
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

function windowChars(text, cfg) {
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
  var errs = collectErrorLines(omitted, baseLine, 0, errBudget, Math.min(cfg.maxErrorLines, 8), cfg.maxLineChars)
  var parts = [head]
  if (errs.lines.length > 0) {
    parts.push('[... error-like lines kept from omitted region (' + errs.lines.length + ') ...]\n' + errs.lines.join('\n'))
  }
  parts.push('[... ' + omitted.length + ' chars omitted ...]')
  parts.push(tail)
  return {
    body: parts.join('\n\n'),
    omittedLines: countNewlines(omitted),
    omittedChars: omitted.length,
    keptErrorLines: errs.lines.length
  }
}

/** Apply the cheapest safe transform and return the best body, or null. */
export function optimizeBody(text, cfg) {
  var best = null
  function consider(body, kind, lossless, details) {
    if (!body || body.length >= text.length) return
    if (!best || body.length < best.body.length) {
      best = { body: body, kind: kind, lossless: lossless, details: details || {} }
    }
  }
  if (cfg.denoise !== false) {
    var d = denoise(text)
    if (d.changed) consider(d.text, 'denoise', d.folded === 0, { foldedRepeats: d.folded })
  }
  if (cfg.jsonCompact !== false) {
    var j = tryJsonCompact(text, cfg)
    if (j) consider(j.text, j.kind, true, {})
  }
  // Adaptive window: the old `length > budgetChars` trigger left a dead zone
  // between minChars and budgetChars (e.g. 1.5k-8k), where only denoise/JSON
  // applied and typical shell/code output could never qualify. For shorter
  // inputs, scale the window budget down so the header + kept body still fit
  // under keepRatioMax and the minSavingChars gate.
  var base = best ? best.body : text
  var baseKind = best ? best.kind : 'window'
  var threshold = Math.max(700, Math.min(Number(cfg.minChars) || 0, 1500))
  if (base.length > threshold) {
    var hardBudget = Math.max(600, Number(cfg.budgetChars) || 8000)
    var adaptive = Math.floor(base.length * cfg.keepRatioMax) - 360
    var windowBudget = Math.min(hardBudget, Math.max(600, adaptive))
    if (base.length > windowBudget) {
      var wcfg = windowBudget === cfg.budgetChars ? cfg : Object.assign({}, cfg, { budgetChars: windowBudget })
      var w = windowLines(base, wcfg) || windowChars(base, wcfg)
      if (w) {
        var combined = {}
        for (var k in (best ? best.details : {})) combined[k] = best.details[k]
        for (var w2 in w) combined[w2] = w[w2]
        consider(w.body, best ? baseKind + '+window' : 'window', false, combined)
      }
    }
  }
  return best
}
