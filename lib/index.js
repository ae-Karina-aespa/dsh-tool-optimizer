/**
 * dsh-tool-optimizer — thin Cordis plugin entry (architecture v2).
 *
 * Layers:
 *   config.js     presets + config normalization + per-tool overrides
 *   optimize.js   pure text transforms (denoise / JSON table / window)
 *   spill.js      reversible storage (host spillStore -> private file fallback)
 *   optimizer.js  tools/post-execute handler (dedupe / compress / shadow)
 *   batch-tool.js optional batch_tools composite tool definition
 *   telemetry.js  aggregated stats + optional per-call JSONL audit log
 *
 * Safety invariants: reversible-before-replace, never-worse gates, exceptions
 * swallowed into the untouched decision, zero network/subprocess/external deps.
 */

import os from 'node:os'
import path from 'node:path'
import { normalizeConfig } from './config.js'
import { createTelemetry } from './telemetry.js'
import { createSpiller } from './spill.js'
import { createPostExecuteHandler } from './optimizer.js'
import { createBatchToolDefinition } from './batch-tool.js'

export const name = 'tool-optimizer'
export const inject = ['tools']

export function applyCore(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  const baseDir = path.join(os.homedir(), '.dsh', 'tool-optimizer')
  if (!cfg.statsFile) cfg.statsFile = path.join(baseDir, 'stats.json')
  if (!cfg.spillDir) cfg.spillDir = path.join(baseDir, 'spill')
  if (!cfg.callLogFile) cfg.callLogFile = path.join(path.dirname(cfg.statsFile), 'calls.jsonl')

  const telemetry = createTelemetry(cfg)
  // Provenance: stats.json is written as soon as the plugin loads, even if no
  // tool result ever qualifies, so "enabled" is observable.
  telemetry.stats.loads = (Number(telemetry.stats.loads) || 0) + 1
  telemetry.stats.lastLoadAt = Date.now()
  telemetry.scheduleSave()
  const spiller = createSpiller(ctx, cfg)
  const handler = createPostExecuteHandler(ctx, cfg, telemetry, spiller)

  ctx.on('tools/post-execute', handler.onPostExecute, { prepend: true })

  function registerBatchTools() {
    if (cfg.batchTool === false || cfg.shadowMode === true) return false
    if (!ctx.tools || typeof ctx.tools.register !== 'function') return false
    try {
      const definition = createBatchToolDefinition(cfg, ctx, function (field, delta) {
        telemetry.stats[field] = (Number(telemetry.stats[field]) || 0) + (delta === undefined ? 1 : delta)
        telemetry.scheduleSave()
      })
      ctx.tools.register(definition)
      return true
    } catch (error) {
      try {
        if (typeof ctx.logger?.warn === 'function') {
          ctx.logger.warn('[tool-optimizer] batch_tools registration failed: ' + (error && error.message ? error.message : String(error)))
        }
      } catch { /* ignore */ }
      return false
    }
  }

  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(function () {
        return function () { void telemetry.flush() }
      }, 'tool-optimizer stats flush')
    } catch { /* optional */ }
  }
  return { cfg, telemetry, registerBatchTools }
}

export function apply(ctx, rawConfig) {
  const core = applyCore(ctx, rawConfig)
  core.registerBatchTools()
}
