/**
 * dsh-tool-optimizer — thin Cordis plugin entry (architecture v3).
 *
 * Layers:
 *   config.js             defaults/presets + config normalization
 *   policy.js             allowlist admission, sensitivity, output classification
 *   tokens.js             UTF-8 bytes + heuristic token estimate
 *   transforms/           denoise / JSON / window (pure functions)
 *   optimize.js           strategy orchestrator facade
 *   spill.js              reversible storage + retention/quota cleanup
 *   optimizer.js          tools/post-execute handler (policy/dedupe/compress/shadow)
 *   batch-tool.js         optional batch_tools composite tool definition
 *   telemetry.js          stats.json + calls.jsonl + batch-calls.jsonl
 *
 * Safety invariants: allowlist-first admission, strict/structured/log output
 * strategies, reversible-before-replace, never-worse gates, exceptions
 * swallowed into the untouched decision, zero network/subprocess/external deps.
 */

import os from 'node:os'
import path from 'node:path'
import { normalizeConfig } from './config.js'
import { createTelemetry } from './telemetry.js'
import { createSpiller } from './spill.js'
import { createPostExecuteHandler } from './optimizer.js'
import { createBatchToolDefinition } from './batch-tool.js'
import { createExpandToolDefinition } from './expand-tool.js'
import { createToolAdapter } from './tool-adapter.js'
import { estimateDefinitionTokens } from './net-savings.js'

export const name = 'tool-optimizer'
export const inject = ['tools']

export function applyCore(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  const baseDir = path.join(os.homedir(), '.dsh', 'tool-optimizer')
  if (!cfg.statsFile) cfg.statsFile = path.join(baseDir, 'stats.json')
  if (!cfg.spillDir) cfg.spillDir = path.join(baseDir, 'spill')
  if (!cfg.callLogFile) cfg.callLogFile = path.join(path.dirname(cfg.statsFile), 'calls.jsonl')
  if (!cfg.batchLogFile) cfg.batchLogFile = path.join(path.dirname(cfg.statsFile), 'batch-calls.jsonl')

  const telemetry = createTelemetry(cfg)
  telemetry.stats.loads = (Number(telemetry.stats.loads) || 0) + 1
  telemetry.stats.lastLoadAt = Date.now()
  telemetry.scheduleSave()
  const adapter = createToolAdapter(ctx, cfg, {
    onChange(summary) {
      try { telemetry.setRegistrySnapshot(summary); telemetry.scheduleSave() } catch { /* ignore */ }
    }
  })
  telemetry.setRegistrySnapshot(adapter.getSummary())
  telemetry.scheduleSave()
  const spiller = createSpiller(ctx, cfg)
  void spiller.cleanup().catch(() => {})
  const handler = createPostExecuteHandler(ctx, cfg, telemetry, spiller, adapter)

  ctx.on('tools/post-execute', handler.onPostExecute, { prepend: true })

  function recordSchemaOverhead(definition) {
    if (!definition || typeof definition.name !== 'string') return
    const table = telemetry.stats.schemaByTool && typeof telemetry.stats.schemaByTool === 'object' ? telemetry.stats.schemaByTool : {}
    table[definition.name] = estimateDefinitionTokens(definition)
    telemetry.stats.schemaByTool = table
    telemetry.stats.schemaOverheadTokensEst = Object.values(table).reduce((sum, n) => sum + (Number(n) || 0), 0)
    telemetry.scheduleSave()
  }

  function registerBatchTools() {
    if (cfg.batchTool === false || cfg.shadowMode === true) return false
    if (!ctx.tools || typeof ctx.tools.register !== 'function') return false
    try {
      const definition = createBatchToolDefinition(cfg, ctx, function (field, delta) {
        telemetry.stats[field] = (Number(telemetry.stats[field]) || 0) + (delta === undefined ? 1 : delta)
        telemetry.scheduleSave()
      }, { noteBatch: telemetry.noteBatch })
      ctx.tools.register(definition)
      recordSchemaOverhead(definition)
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

  function registerExpandTool() {
    if (cfg.expandTool === false || cfg.shadowMode === true) return false
    if (!ctx.tools || typeof ctx.tools.register !== 'function') return false
    try {
      const definition = createExpandToolDefinition(cfg, spiller, function (field, delta, meta) {
        const amount = delta === undefined ? 1 : delta
        telemetry.stats[field] = (Number(telemetry.stats[field]) || 0) + amount
        if (field === 'readbackTokensEst') {
          telemetry.noteReadback(meta && meta.tool ? meta.tool : 'unknown', amount, meta && meta.lines ? meta.lines : 0)
        }
        telemetry.scheduleSave()
      })
      ctx.tools.register(definition)
      recordSchemaOverhead(definition)
      return true
    } catch (error) {
      try {
        if (typeof ctx.logger?.warn === 'function') {
          ctx.logger.warn('[tool-optimizer] optimizer_expand registration failed: ' + (error && error.message ? error.message : String(error)))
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
  return { cfg, telemetry, spiller, adapter, registerBatchTools, registerExpandTool, refreshRegistry: function () {
    const summary = adapter.refresh('post-register')
    telemetry.setRegistrySnapshot(summary)
    telemetry.scheduleSave()
    return summary
  } }
}

export function apply(ctx, rawConfig) {
  const core = applyCore(ctx, rawConfig)
  core.registerBatchTools()
  core.registerExpandTool()
  core.refreshRegistry()
  return core
}
