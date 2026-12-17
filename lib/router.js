/**
 * Output-type strategy router (0.5.0).
 *
 * The plugin identifies the output type FIRST, then routes by risk level:
 *
 *   JSON        -> structured-json      (lossless only)
 *   Log         -> log-window           (error-first head/tail + samples)
 *   Search      -> search-window        (keep top-ranked results, sample rest)
 *   Plain text  -> text-denoise-window  (denoise + conservative window)
 *   Code        -> strict-passthrough   (never compressed by default)
 *   Diff        -> strict-passthrough   (full change context kept)
 *   Test/config -> strict-passthrough
 *   Image/media -> passthrough          (handled before text: media refs kept)
 *   Very long   -> window + section index + on-demand readback
 *   Uncertain   -> strict-passthrough   (when unsure, do not compress)
 */

import { classifyOutput } from './policy.js'

export const ROUTES = {
  structured: { strategy: 'structured-json', losslessOnly: true, risk: 'lossless' },
  search: { strategy: 'search-window', losslessOnly: false, risk: 'lossy-eligible' },
  tabular: { strategy: 'table-window', losslessOnly: false, risk: 'lossy-eligible' },
  log: { strategy: 'log-window', losslessOnly: false, risk: 'lossy-eligible' },
  text: { strategy: 'text-denoise-window', losslessOnly: false, risk: 'lossy-eligible' },
  strict: { strategy: 'strict-passthrough', losslessOnly: true, risk: 'protected' }
}

const UNCERTAIN_REASONS = new Set(['uncertain-code', 'uncertain-code-fence'])

export function routeOutput(text, cfg) {
  const cls = classifyOutput(text)
  if (UNCERTAIN_REASONS.has(cls.reason) && cfg && cfg.uncertainSkip === false) {
    return {
      mode: 'text', reason: cls.reason + '-downgraded', risk: 'lossy-eligible',
      strategy: 'text-denoise-window', allowLossy: !(cfg && cfg.strictMode === true)
    }
  }
  let mode = cls.mode
  if (mode === 'search' && cfg && cfg.searchWindow === false) mode = 'text'
  const base = ROUTES[mode] || ROUTES.strict
  const allowLossy = base.losslessOnly ? false : !(cfg && cfg.strictMode === true)
  return {
    mode,
    reason: cls.reason,
    risk: cls.risk,
    strategy: mode === 'search' && cfg && cfg.searchWindow === false ? 'text-denoise-window' : base.strategy,
    allowLossy
  }
}
