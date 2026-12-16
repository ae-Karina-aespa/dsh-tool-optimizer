/**
 * Byte and token estimation helpers.
 * The token estimate is a cheap heuristic, not a model tokenizer. Callers must
 * keep presenting token numbers as estimates, never as billed/actual tokens.
 */

export function utf8Bytes(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8')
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
