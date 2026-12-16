/**
 * JSON transforms.
 * - json-min uses raw whitespace stripping outside strings, preserving every
 *   token (including unsafe integers, -0, 1.0, duplicate keys and escapes).
 * - json-table is only used after a metadata scan proves the parsed values are
 *   safe to re-serialize (no duplicate keys, safe finite numbers).
 */

export function stripJsonWhitespace(text) {
  var out = ''
  var inString = false
  var escaped = false
  for (var i = 0; i < text.length; i++) {
    var ch = text[i]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; out += ch; continue }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue
    out += ch
  }
  return out
}

function analyzeJson(text) {
  var i = 0
  var duplicateKeys = false
  var unsafeNumbers = false
  var tableSafeNumbers = true

  function skipWs() {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++
  }
  function parseString() {
    var start = i
    i++
    while (i < text.length) {
      var ch = text[i]
      if (ch === '\\') { i += 2; continue }
      if (ch === '"') { i++; break }
      i++
    }
    return JSON.parse(text.slice(start, i))
  }
  function parseNumber() {
    var start = i
    if (text[i] === '-') i++
    while (i < text.length && text[i] >= '0' && text[i] <= '9') i++
    if (text[i] === '.') { i++; while (i < text.length && text[i] >= '0' && text[i] <= '9') i++ }
    if (text[i] === 'e' || text[i] === 'E') {
      i++
      if (text[i] === '+' || text[i] === '-') i++
      while (i < text.length && text[i] >= '0' && text[i] <= '9') i++
    }
    var tok = text.slice(start, i)
    if (!/[.eE]/.test(tok)) {
      var n = Number(tok)
      if (!Number.isSafeInteger(n)) { unsafeNumbers = true; tableSafeNumbers = false }
    } else {
      var num = Number(tok)
      if (!Number.isFinite(num)) { unsafeNumbers = true; tableSafeNumbers = false }
      var sig = tok.replace(/^[-+]/, '').replace(/[eE].*$/, '').replace('.', '').replace(/^0+/, '')
      if (sig.length > 15) tableSafeNumbers = false
    }
    if (tok === '-0') tableSafeNumbers = false
  }
  function parseObject() {
    i++
    skipWs()
    var keys = new Set()
    if (text[i] === '}') { i++; return }
    while (i < text.length) {
      skipWs()
      var key = parseString()
      if (keys.has(key)) duplicateKeys = true
      keys.add(key)
      skipWs()
      if (text[i] !== ':') return
      i++
      parseValue()
      skipWs()
      if (text[i] === ',') { i++; continue }
      if (text[i] === '}') { i++; return }
      return
    }
  }
  function parseArray() {
    i++
    skipWs()
    if (text[i] === ']') { i++; return }
    while (i < text.length) {
      parseValue()
      skipWs()
      if (text[i] === ',') { i++; continue }
      if (text[i] === ']') { i++; return }
      return
    }
  }
  function parseValue() {
    skipWs()
    var ch = text[i]
    if (ch === '"') { parseString(); return }
    if (ch === '{') { parseObject(); return }
    if (ch === '[') { parseArray(); return }
    if (ch === '-' || (ch >= '0' && ch <= '9')) { parseNumber(); return }
    if (text.startsWith('true', i)) { i += 4; return }
    if (text.startsWith('false', i)) { i += 5; return }
    if (text.startsWith('null', i)) { i += 4; return }
    i++
  }

  parseValue()
  return { duplicateKeys: duplicateKeys, unsafeNumbers: unsafeNumbers, tableSafeNumbers: tableSafeNumbers }
}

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

  var compact = stripJsonWhitespace(t)
  var best = null
  if (compact.length < text.length) {
    best = { text: compact, kind: 'json-min', lossless: true, lossiness: 'lossless', details: {} }
  }
  if (cfg && cfg.jsonTable !== false && Array.isArray(obj) && obj.length >= 12) {
    var meta = analyzeJson(t)
    if (!meta.duplicateKeys && meta.tableSafeNumbers && !meta.unsafeNumbers) {
      var table = jsonTable(obj)
      if (table && (!best || table.length < best.text.length)) {
        best = { text: table, kind: 'json-table', lossless: true, lossiness: 'lossless', details: {} }
      }
    }
  }
  return best
}
