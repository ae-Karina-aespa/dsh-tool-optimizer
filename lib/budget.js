/**
 * Token budget helpers (0.5.0).
 * Runtime accounting for per-turn cumulative output and repeated-tool notices.
 * Pure in-memory state; the optimizer handler owns the policy decisions.
 */

export function turnKeyOf(exec, sessionId) {
  const step = exec && typeof exec === 'object' ? exec.toolStep : undefined
  const candidates = [
    step && step.turn, step && step.turnId, step && step.turnIndex,
    exec && exec.turnId, exec && exec.turn
  ]
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value)) return (sessionId || 'global') + ':t' + value
    if (typeof value === 'string' && value.length > 0) return (sessionId || 'global') + ':t' + value
  }
  return (sessionId || 'global') + ':session'
}

/** Best-effort target extraction (for repeated-tool notes / diagnostics only). */
export function targetOfArguments(args) {
  if (!args || typeof args !== 'object') return ''
  const keys = ['file_path', 'filePath', 'path', 'file', 'target', 'url', 'pattern', 'query']
  for (const key of keys) {
    if (typeof args[key] === 'string' && args[key].length > 0) return key + '=' + args[key]
  }
  return ''
}

export function createBudgetTracker() {
  const turnTokens = new Map()
  const toolCounts = new Map()
  function prune(map, max) {
    if (map.size <= max) return
    for (const key of map.keys()) {
      map.delete(key)
      if (map.size <= max / 2) break
    }
  }
  return {
    getTurnTokens(key) {
      return turnTokens.get(key) || 0
    },
    addTurnTokens(key, tokens) {
      const n = Math.max(0, Number(tokens) || 0)
      turnTokens.set(key, (turnTokens.get(key) || 0) + n)
      prune(turnTokens, 400)
    },
    noteToolCall(sessionKey, toolName) {
      const key = sessionKey + '\u0000' + toolName
      const count = (toolCounts.get(key) || 0) + 1
      toolCounts.set(key, count)
      prune(toolCounts, 600)
      return count
    }
  }
}
