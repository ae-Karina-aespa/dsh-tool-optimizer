/**
 * Net Savings Engine (0.5.0).
 *
 * Separates three accounting classes that must never be mixed into one number:
 *   1. measured     — byte counts and call counts observed locally
 *   2. estimated    — heuristic token estimates (never billed tokens)
 *   3. billing      — provider API metering; NOT visible to this plugin
 *
 * `netSavedTokensEst` subtracts plug-in tool readback tokens from gross
 * estimated savings. Tool-schema overhead is reported as a per-request
 * estimate and is not folded into the net number because the plugin cannot
 * observe how the host caches or sends system prompts.
 */

import { estimateTokens } from './tokens.js'

/** Heuristic token cost of one registered tool definition (schema + guidance). */
export function estimateDefinitionTokens(definition) {
  if (!definition || typeof definition !== 'object') return 0
  try {
    const payload = {
      name: definition.name,
      description: definition.description,
      parameters: definition.parameters,
      ...(definition.guidance && typeof definition.guidance.text === 'string'
        ? { guidance: definition.guidance.text }
        : {})
    }
    return estimateTokens(JSON.stringify(payload))
  } catch {
    return 0
  }
}

export function summarizeNetSavings(stats) {
  const s = stats && typeof stats === 'object' ? stats : {}
  const n = (key) => Number(s[key]) || 0

  const bytesBefore = n('bytesBefore')
  const bytesAfter = n('bytesAfter')
  const tokensBefore = n('tokensBeforeEst')
  const tokensAfter = n('tokensAfterEst')
  const legacySaved = n('tokensSavedEst')
  const grossSaved = (tokensBefore > 0 || tokensAfter > 0)
    ? Math.max(0, tokensBefore - tokensAfter)
    : legacySaved
  const readback = n('readbackTokensEst')
  const schemaPerRequest = n('schemaOverheadTokensEst')

  return {
    measured: {
      bytesBefore,
      bytesAfter,
      bytesSaved: Math.max(0, bytesBefore - bytesAfter),
      optimizedCalls: n('optimized'),
      dedupedCalls: n('deduped')
    },
    estimated: {
      tokensBeforeEst: tokensBefore,
      tokensAfterEst: tokensAfter,
      grossSavedTokensEst: grossSaved,
      readbackTokensEst: readback,
      readbackCalls: n('expandCalls'),
      netSavedTokensEst: grossSaved - readback
    },
    pluginOverhead: {
      schemaTokensEstPerRequest: schemaPerRequest,
      basis: 'registered batch_tools / optimizer_expand definitions including guidance; per API request unless the host prompt cache absorbs it',
      basisTokens: 'heuristic estimate (ASCII/3.6 + non-ASCII*0.9)'
    },
    billing: {
      status: 'unavailable',
      apiMeteredTokens: null,
      apiCost: null,
      note: 'Provider billing and tokenizer usage are not visible to this plugin; never present these estimates as billed savings.'
    },
    unattributable: {
      note: 'Prompt-cache hit/miss changes, host system-prompt changes and model behavior are not observable here; real-money savings cannot be attributed without provider billing data.'
    }
  }
}
