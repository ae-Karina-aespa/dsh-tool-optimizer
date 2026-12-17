/**
 * Pure optimization pipeline facade.
 * Strategy selection:
 *   strict     -> no transform (code, diff, config, test output)
 *   structured -> JSON-only transforms, never a plain-text window
 *   log/text   -> denoise and/or window with important lines + middle samples
 */

import { utf8Bytes, estimateTokens } from './tokens.js'
import { classifyOutput } from './policy.js'
import { routeOutput } from './router.js'
import { denoise } from './transforms/denoise.js'
import { jsonTable, tryJsonCompact, stripJsonWhitespace } from './transforms/json.js'
import { windowText } from './transforms/window.js'
import { tableWindow, detectDelimitedTable } from './transforms/table.js'
import { searchWindow } from './transforms/search.js'
import { tryToolTransform } from './tool-policies.js'

export { utf8Bytes, estimateTokens, denoise, jsonTable, tryJsonCompact, stripJsonWhitespace, tableWindow, detectDelimitedTable, searchWindow, classifyOutput }

export function flattenPlainText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content) || content.length !== 1) return undefined
  const block = content[0]
  if (!block || block.type !== 'text' || typeof block.text !== 'string') return undefined
  return block.text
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

/**
 * Apply the best safe transform for the classified output, or return null.
 * The caller still applies spill/header/ratio gates before replacing output.
 */
export function optimizeBody(text, cfg, toolName) {
  var best = null
  function consider(body, kind, lossiness, details, strategy, tool) {
    if (!body || body.length >= text.length) return
    if (!best || body.length < best.body.length) {
      best = {
        body: body,
        kind: kind,
        lossless: lossiness === 'lossless',
        lossiness: lossiness || 'lossy_truncation',
        details: details || {},
        strategy: strategy,
        ...(tool ? { tool: tool } : {})
      }
    }
  }

  const cls = routeOutput(text, cfg)
  if (cls.mode === 'structured') {
    if (cfg.jsonCompact !== false) {
      var j = tryJsonCompact(text, cfg)
      if (j) consider(j.text, j.kind, j.lossiness || 'lossless', j.details, cls.strategy)
    }
    return best
  }

  // 0.6.0: verified-name specialized tool policies (pwsh / grep / glob).
  // A recognized specialized format is handled only by that policy: when it
  // declines (malformed, partial, strict output, no saving) we do not fall
  // back to the generic window that might drop tool-specific semantics.
  if (typeof toolName === 'string' && toolName) {
    const specialized = tryToolTransform(toolName, text, cfg, cls)
    if (specialized && specialized.recognized) {
      if (specialized.candidate) return specialized.candidate
      return null
    }
  }

  if (cls.mode === 'strict') return null

  var thresholdEarly = Math.max(700, Math.min(Number(cfg.minChars) || 0, 1500))
  if (cls.mode === 'search') {
    if (text.length > thresholdEarly) {
      var hardBudgetSearch = Math.max(600, Number(cfg.budgetChars) || 8000)
      var adaptiveSearch = Math.floor(text.length * cfg.keepRatioMax) - 420
      var budgetSearch = Math.min(hardBudgetSearch, Math.max(600, adaptiveSearch))
      if (text.length > budgetSearch) {
        var scfg = budgetSearch === cfg.budgetChars ? cfg : Object.assign({}, cfg, { budgetChars: budgetSearch })
        var sw = searchWindow(text, scfg)
        if (sw) consider(sw.body, 'search', 'lossy_truncation', Object.assign({ mode: 'search' }, sw), cls.strategy)
      }
    }
    return best
  }

  if (cls.mode === 'tabular') {
    if (text.length > thresholdEarly) {
      var hardBudgetEarly = Math.max(600, Number(cfg.budgetChars) || 8000)
      var adaptiveEarly = Math.floor(text.length * cfg.keepRatioMax) - 420
      var budgetEarly = Math.min(hardBudgetEarly, Math.max(600, adaptiveEarly))
      if (text.length > budgetEarly) {
        var tcfg = budgetEarly === cfg.budgetChars ? cfg : Object.assign({}, cfg, { budgetChars: budgetEarly })
        var t = tableWindow(text, tcfg)
        if (t) consider(t.body, 'table', 'lossy_truncation', Object.assign({ mode: 'tabular' }, t), cls.strategy)
      }
    }
    return best
  }

  if (cfg.denoise !== false) {
    var d = denoise(text)
    if (d.changed) consider(d.text, 'denoise', d.lossiness, { foldedRepeats: d.folded, mode: cls.mode }, cls.strategy)
  }
  if (cfg.jsonCompact !== false) {
    var j2 = tryJsonCompact(text, cfg)
    if (j2) consider(j2.text, j2.kind, j2.lossiness || 'lossless', j2.details, cls.strategy)
  }

  var threshold = Math.max(700, Math.min(Number(cfg.minChars) || 0, 1500))
  if (text.length > threshold) {
    var hardBudget = Math.max(600, Number(cfg.budgetChars) || 8000)
    var adaptive = Math.floor(text.length * cfg.keepRatioMax) - 420
    var windowBudget = Math.min(hardBudget, Math.max(600, adaptive))
    if (text.length > windowBudget) {
      var wcfg = windowBudget === cfg.budgetChars ? cfg : Object.assign({}, cfg, { budgetChars: windowBudget })
      var w = windowText(text, wcfg, cls.mode)
      if (w) consider(w.body, 'window', 'lossy_truncation', Object.assign({ mode: cls.mode }, w), cls.strategy)
    }
  }
  return best
}
