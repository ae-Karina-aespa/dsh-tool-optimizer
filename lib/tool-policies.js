/**
 * Per-tool output policies (0.6.0, unreleased).
 *
 * The adapter verifies *which* tools the host actually registered. This module
 * defines how a verified tool's output is transformed. Admission remains in
 * config/policy; a tool not present here keeps the generic router behavior.
 *
 * Default decision for search_context: NOT admitted by default (allowTools
 * excludes it). It can be opted in explicitly with allowTools; no alias grant.
 */

import { pwshTransform } from './transforms/pwsh.js'
import { grepTransform } from './transforms/grep-output.js'
import { globTransform } from './transforms/glob-output.js'

export const SPECIALIZED_TOOL_NAMES = Object.freeze(['pwsh', 'grep', 'glob'])
export const PROTECTED_DEFAULT_TOOL_NAMES = Object.freeze(['read', 'write', 'edit', 'apply_patch', 'compress', 'send_message', 'search_context'])
export const SEARCH_CONTEXT_DEFAULT_DECISION = 'protected-not-admitted: allowTools excludes search_context; explicit opt-in required'

export function tryToolTransform(toolName, text, cfg, route) {
  if (toolName === 'pwsh') return pwshTransform(text, cfg, route)
  if (toolName === 'grep') return grepTransform(text, cfg)
  if (toolName === 'glob') return globTransform(text, cfg)
  return { recognized: false, candidate: null }
}

export function hasSpecializedToolPolicy(toolName) {
  return SPECIALIZED_TOOL_NAMES.includes(toolName)
}
