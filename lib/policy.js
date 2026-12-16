/**
 * Policy layer: tool admission, sensitive-tool protection, output type
 * classification and secret/preserve-pattern checks. Pure module.
 *
 * Safety stance: tool-level allowlist first. `ops_bash` and other multi-purpose
 * tools are not admitted by default; users opt in per tool. Even an admitted
 * tool's output can still be classified as strict/structured and handled with a
 * narrower strategy.
 */

import { detectDelimitedTable } from './transforms/table.js'

const SENSITIVE_TOOL_NAME_RE = /^(?:git(?:[_-](?:diff|status|log|show|apply|commit|checkout|merge|rebase))?|tests?|test[_-]?runner|pytest|vitest|jest|mocha|go[_-]?test|cargo[_-]?test|schema|openapi|swagger|config|settings|security|audit|permissions?|credentials?|secrets?)(?:$|[_-])/i

const DIFF_RE = /^(?:diff --git |Index: |--- |\+\+\+ |@@ -\d+|\*\*\* (?:Begin|Update|Add|Delete) Patch)/m
const JSON_START_RE = /^[\s]*[[{]/
const JSON_END_RE = /[\]}][\s]*$/
const TEST_OUTPUT_SIGNAL_RE = /^(?:not ok \d+\b|ok \d+ - |--- FAIL:|(?:PASS|FAIL)\s+\S+.*\(\d+(?:\.\d+)?(?:ms|s)\)|(?:pytest|vitest|jest)\s|Test Suites?:|Tests?:\s+\d+|expected:?|received:?|--- expected|\+\+\+ actual)/
const LOG_RE = /(?:^|\n)\s*(?:\[?\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}:\d{2}|\d{2}:\d{2}:\d{2}\b|\[?(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)\]?\b)/

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/i,
  /\b(?:api[_-]?key|secret|password|passwd|token|authorization)\s*[:=]\s*['"]?[A-Za-z0-9_./+=-]{12,}/i,
]

export function isSecretLike(text) {
  if (typeof text !== 'string' || text.length === 0) return false
  for (const re of SECRET_PATTERNS) {
    if (re.test(text)) return true
  }
  return false
}

export function compilePreservePatterns(patterns) {
  const out = []
  if (!Array.isArray(patterns)) return out
  for (const item of patterns) {
    if (typeof item !== 'string' || item.length === 0) continue
    try {
      out.push({ source: item, re: new RegExp(item, 'm') })
    } catch { /* ignore invalid user regex; never break tool calls */ }
  }
  return out
}

export function matchesPreservePattern(text, compiledPatterns) {
  if (!Array.isArray(compiledPatterns)) return null
  for (const item of compiledPatterns) {
    if (item && item.re && item.re.test(text)) return item.source
  }
  return null
}

function looksLikeDiff(text) {
  return DIFF_RE.test(text)
}

function looksLikeTestOutput(text) {
  const lines = text.split('\n').filter(l => l.trim().length > 0).slice(0, 500)
  if (lines.length < 2) return false
  let hits = 0
  for (const line of lines) {
    if (TEST_OUTPUT_SIGNAL_RE.test(line.trim())) hits++
    if (hits >= 2) return true
  }
  return false
}

function looksLikeJson(text) {
  const trimmed = text.trim()
  if (trimmed.length < 2) return false
  if (!JSON_START_RE.test(trimmed) || !JSON_END_RE.test(trimmed)) return false
  if (trimmed.length <= 2000000) {
    try {
      const parsed = JSON.parse(trimmed)
      return parsed !== null && typeof parsed === 'object'
    } catch {
      return false
    }
  }
  // Huge bracketed text: keep the conservative JSON-only strategy rather than
  // risking a plain-text window over something that is probably JSON.
  return true
}

function codeLineScore(text) {
  const lines = text.split('\n').filter(l => l.trim().length > 0).slice(0, 240)
  if (lines.length < 4) return 0
  if (lines[0].startsWith('#!')) return 1
  let hits = 0
  const indicators = [
    /^\s*(?:import|export|from|package|using|namespace|#include|#define)\b/,
    /^\s*(?:async\s+)?(?:function|def|class|interface|struct|enum|fn|func)\b/,
    /^\s*(?:const|let|var|public|private|protected|static|final|return|throws|yield)\b/,
    /^\s*(?:if|for|while|switch|catch)\s*[({]/,
    /\b(?:=>|::|\bself\.)\b/,
    /[{}]\s*;?\s*$/,
    /^\s*<\/?[A-Za-z][\w:-]*(?:\s|>|\/>)/,
  ]
  for (const line of lines) {
    if (indicators.some(re => re.test(line))) hits++
  }
  return hits / lines.length
}

function looksLikeConfig(text) {
  const lines = text.split('\n').filter(l => l.trim().length > 0).slice(0, 240)
  if (lines.length < 4) return false
  let pairs = 0
  for (const line of lines) {
    if (/^\s*(?:[A-Za-z0-9_.-]+\s*[:=]\s*\S|-\s+[A-Za-z0-9_.-]+\s*:)/.test(line)) pairs++
  }
  return pairs / lines.length >= 0.6
}

/**
 * Classify output so the optimizer chooses a safer strategy:
 * - strict: code/diff/config/test output, never window or normalize
 * - structured: JSON-like, only JSON transforms (no plain-text window)
 * - log: timestamp/level bearing logs, use window with error/status + middle samples
 * - text: generic plain text, use conservative window with middle samples
 */
export function classifyOutput(text) {
  const sample = typeof text === 'string' ? text.slice(0, 200000) : ''
  if (looksLikeDiff(sample)) return { mode: 'strict', reason: 'diff' }
  if (looksLikeTestOutput(sample)) return { mode: 'strict', reason: 'test-output' }
  if (looksLikeJson(typeof text === 'string' ? text : sample)) return { mode: 'structured', reason: 'json' }
  if (codeLineScore(sample) >= 0.30) return { mode: 'strict', reason: 'code' }
  if (looksLikeConfig(sample)) return { mode: 'strict', reason: 'config' }
  if (detectDelimitedTable(sample)) return { mode: 'tabular', reason: 'table' }
  if (LOG_RE.test(sample)) return { mode: 'log', reason: 'log' }
  return { mode: 'text', reason: 'text' }
}

export function isSensitiveTool(name, cfg) {
  if (!name) return true
  const list = cfg && Array.isArray(cfg.sensitiveTools) ? cfg.sensitiveTools : []
  if (list.includes(name)) return true
  return SENSITIVE_TOOL_NAME_RE.test(name)
}

export function isToolAllowed(toolName, cfg, override) {
  if (!toolName) return false
  const skip = cfg && Array.isArray(cfg.skipTools) ? cfg.skipTools : []
  if (skip.includes(toolName)) return false
  if (isSensitiveTool(toolName, cfg)) return false
  if (override && override.enabled === false) return false
  if (override && override.enabled === true) return true
  if (cfg && cfg.allowAllTools === true) return true
  const allow = cfg && Array.isArray(cfg.allowTools) ? cfg.allowTools : []
  return allow.includes('*') || allow.includes(toolName)
}
