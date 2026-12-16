/**
 * Text normalization transform. Every change is reported with an explicit
 * lossiness class: normalization (ANSI/CR/blank) or truncation (folded lines).
 */

const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g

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
  const changed = s !== text
  const lossiness = !changed ? 'lossless' : (folded > 0 ? 'lossy_truncation' : 'lossy_normalization')
  return { text: s, folded: folded, changed: changed, lossiness: lossiness }
}
