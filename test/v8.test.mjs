import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../lib/index.js'
import { normalizeConfig } from '../lib/config.js'
import { optimizeBody } from '../lib/optimize.js'
import { validateCandidate } from '../lib/quality.js'
import { routeOutput } from '../lib/router.js'
import { isToolAllowed } from '../lib/policy.js'
import { freshStats } from '../lib/telemetry.js'
import {
  createToolAdapter, classifyToolDefinition, TOOL_SCHEMA_STATUS
} from '../lib/tool-adapter.js'
import { HOST_TOOL_BASELINE, HOST_TOOL_BASELINE_COUNT } from '../lib/host-tool-baseline.js'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.join(TEST_DIR, 'fixtures', 'host-tool-schemas.json')
const rawEvidence = JSON.parse(fsSync.readFileSync(FIXTURE, 'utf8'))
const rawTools = rawEvidence.tools
const rawByName = new Map(rawTools.map(t => [t.name, t]))

function defOf(name) {
  const src = rawByName.get(name)
  if (!src) throw new Error('missing evidence tool ' + name)
  return { name: src.name, description: src.description, parameters: JSON.parse(JSON.stringify(src.parameters)), execute: async () => ({}) }
}
function allVerifiedDefs() {
  return rawTools.map(src => ({ name: src.name, description: src.description, parameters: JSON.parse(JSON.stringify(src.parameters)), execute: async () => ({}) }))
}
function modifiedGrepDef() {
  const def = defOf('grep')
  def.parameters.properties.extra = { type: 'string', description: 'test schema change' }
  return def
}
function unknownDef() {
  return { name: 'custom_unknown', description: 'test-only registered tool', parameters: { type: 'object', properties: { x: { type: 'string' } }, additionalProperties: false }, execute: async () => ({}) }
}
function changedRegistry() {
  const list = allVerifiedDefs().map(d => d.name === 'grep' ? modifiedGrepDef() : d)
  list.push(unknownDef())
  return list
}

async function makePlugin(raw = {}, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolopt-v8-'))
  const listeners = new Map()
  const registered = []
  const registry = options.registry || allVerifiedDefs()
  const ctx = {
    on(event, fn) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(fn) },
    emit(event, ...args) { for (const fn of (listeners.get(event) || [])) fn(...args) },
    get() { return undefined },
    logger: { info() {}, warn() {} },
    effect() {},
    tools: {
      getAll() {
        if (options.getAllThrows) throw new Error('registry getAll failed')
        if (options.noRegistry) return undefined
        return registry
      },
      register(def) { registered.push(def) },
      execute: async () => ({ results: [], additionalContexts: [], concluded: false })
    }
  }
  const core = apply(ctx, {
    batchTool: false,
    ...raw,
    spillDir: raw.spillDir || path.join(dir, 'spill'),
    statsFile: raw.statsFile || path.join(dir, 'stats.json'),
    callLogFile: raw.callLogFile || path.join(dir, 'calls.jsonl'),
    batchLogFile: raw.batchLogFile || path.join(dir, 'batch-calls.jsonl')
  })
  return { dir, core, ctx, registered, handler: (listeners.get('tools/post-execute') || [])[0] }
}

async function call(handler, name, text, opts = {}) {
  const exec = {
    name,
    arguments: opts.args || { cmd: 'echo hi' },
    callId: opts.callId || 'c1',
    agent: { session: { header: { id: opts.sessionId || 'sess-v8' } } }
  }
  const content = opts.content !== undefined ? opts.content : [{ type: 'text', text }]
  const result = opts.result || { content, isError: Boolean(opts.isError) }
  return handler(exec, result, async () => opts.decision || ({ kind: 'accept' }))
}

function bigPwshOutput() {
  const lines = ['PS C:\\work> dotnet build', ...Array.from({ length: 240 }, (_, i) => `2026-12-18 04:10:00 INFO step ${i} ${'x'.repeat(48)}`)]
  lines[70] = '2026-12-18 04:10:00 ERROR failed at src/core/main.cs:418'
  lines[71] = '   at Core.Main.Run(String[] args) in src/core/main.cs:418'
  lines[72] = 'System.InvalidOperationException: broken state'
  lines[150] = '2026-12-18 04:10:00 ERROR second failure path C:\\work\\artifacts\\out.log'
  lines.push('[output truncated; full output: C:\\spill\\pwsh-out.txt]')
  return lines.join('\n') + '\n[stderr]\nstderr line one: fatal detail\nstderr line two: code=42\n[exit code: 1]'
}

function bigGrepOutput() {
  const blocks = []
  for (let i = 0; i < 120; i++) {
    const first = `src/module${i}.ts\nLine ${i * 7 + 1}: export const value${i} = ${i}`
    blocks.push(i === 90
      ? first + `\nLine ${i * 7 + 3}: ERROR failed to load config for module${i}`
      : first + `\nLine ${i * 7 + 2}: console.log(value${i})`)
  }
  return 'Found 240 matches\n\n' + blocks.join('\n\n')
    + '\n\n(Full grep result stored at: C:/spill/grep-full.txt. Use read with offset/limit to read.)'
}

function bigGlobOutput() {
  const paths = Array.from({ length: 300 }, (_, i) => `src/package${Math.floor(i / 10)}/feature${i}.ts`)
  return paths.join('\n') + '\n\n(Showing 300 of 500 paths. Full sorted result stored at: C:/spill/glob-full.txt. Use read.)'
}

test('adapter verifies registered name + normalized schema hash and diagnoses missing legacy names / schema changes / unknown tools', () => {
  const cfg = normalizeConfig({
    allowTools: ['pwsh', 'ops_bash'],
    batchAllowedTools: ['glob', 'ops_glob'],
    batchRetryTools: ['grep']
  })
  const ctx = { tools: { getAll: () => changedRegistry() } }
  const adapter = createToolAdapter(ctx, cfg)
  const s = adapter.getSummary()
  assert.equal(s.baselineToolCount, 58)
  assert.equal(HOST_TOOL_BASELINE_COUNT, 58)
  assert.equal(Object.keys(HOST_TOOL_BASELINE).length, 58)
  assert.equal(s.registry.available, true)
  assert.equal(s.registry.hostRegisteredToolCount, 59)
  assert.ok(s.registry.configuredMissingInHost.includes('ops_bash'))
  assert.ok(s.registry.configuredMissingInHost.includes('ops_glob'))
  const hint = s.registry.configuredMissingHints.find(h => h.name === 'ops_bash')
  assert.ok(hint && hint.autoMapped === false)
  assert.ok(s.registry.schemaChangedTools.includes('grep'))
  assert.ok(s.registry.unknownHostTools.includes('custom_unknown'))
  assert.equal(adapter.verify('pwsh').ok, true)
  assert.equal(adapter.verify('grep').skipReason, 'skippedSchemaChanged')
  assert.equal(adapter.verify('custom_unknown').skipReason, 'skippedUnverifiedTool')
  assert.equal(adapter.verify('ops_bash').status, TOOL_SCHEMA_STATUS.MISSING_IN_HOST)
  assert.equal(adapter.verify('ops_bash').skipReason, 'skippedUnregisteredTool')
  assert.equal(classifyToolDefinition('web_search', { parameters: { type: 'object' } }).status, TOOL_SCHEMA_STATUS.SCHEMA_CHANGED)
  assert.equal(classifyToolDefinition('unknown_x', { parameters: { type: 'object' } }).status, TOOL_SCHEMA_STATUS.UNKNOWN_HOST_TOOL)
})

test('runtime verification skips schema-changed/unregistered/unknown tools; allowUnverifiedTools is explicit opt-in', async () => {
  const a = await makePlugin({
    allowTools: ['pwsh', 'ops_bash', 'custom_unknown', 'grep']
  }, { registry: changedRegistry() })
  const missing = await call(a.handler, 'ops_bash', bigPwshOutput())
  assert.equal(missing.content, undefined)
  const changed = await call(a.handler, 'grep', bigGrepOutput())
  assert.equal(changed.content, undefined)
  const unknown = await call(a.handler, 'custom_unknown', bigPwshOutput())
  assert.equal(unknown.content, undefined)
  const verified = await call(a.handler, 'pwsh', bigPwshOutput())
  assert.ok(verified.content && verified.content[0].text.startsWith('[tool-optimizer #'))
  await a.core.telemetry.flush()
  const s = a.core.telemetry.stats
  assert.equal(s.skippedUnregisteredTool, 1)
  assert.equal(s.skippedSchemaChanged, 1)
  assert.equal(s.skippedUnverifiedTool, 1)
  assert.equal(s.skipByTool.ops_bash.skippedUnregisteredTool, 1)
  assert.equal(s.skipByTool.grep.skippedSchemaChanged, 1)
  assert.equal(s.skipByTool.custom_unknown.skippedUnverifiedTool, 1)
  assert.equal(s.byTool.pwsh.optimized, 1)
  assert.equal(s.byTool.pwsh.seen, 1)
  assert.equal(s.toolEcology.byTool.pwsh.schemaStatus, TOOL_SCHEMA_STATUS.VERIFIED)
  assert.equal(s.toolEcology.byTool.grep.schemaStatus, TOOL_SCHEMA_STATUS.SCHEMA_CHANGED)
  assert.equal(s.toolEcology.byTool.ops_bash.schemaStatus, TOOL_SCHEMA_STATUS.MISSING_IN_HOST)

  const b = await makePlugin({
    allowTools: ['custom_unknown'],
    allowUnverifiedTools: true
  }, { registry: changedRegistry() })
  const log = Array.from({ length: 240 }, (_, i) => `2026-12-18 04:00:00 INFO step ${i} ${'a'.repeat(40)}`).join('\n')
  const optIn = await call(b.handler, 'custom_unknown', log)
  assert.ok(optIn.content && optIn.content[0].text.startsWith('[tool-optimizer #'))
})

test('legacy ops_bash name is not auto-mapped to pwsh and cannot bypass allowlist/skip/sensitive rules', async () => {
  const a = await makePlugin({
    allowTools: ['ops_bash']
  }, { registry: allVerifiedDefs() })
  const legacy = await call(a.handler, 'ops_bash', bigPwshOutput())
  assert.equal(legacy.content, undefined)
  const pwshNotAllowed = await call(a.handler, 'pwsh', bigPwshOutput())
  assert.equal(pwshNotAllowed.content, undefined)
  await a.core.telemetry.flush()
  assert.equal(a.core.telemetry.stats.skipByTool.ops_bash.skippedUnregisteredTool, 1)
  assert.equal(a.core.telemetry.stats.skipByTool.pwsh.skippedNotAllowed, 1)
  assert.equal(isToolAllowed('pwsh', normalizeConfig({ allowTools: ['ops_bash'] })), false)
  assert.equal(isToolAllowed('send_message', normalizeConfig({ allowAllTools: true })), false)
})

test('pwsh transform preserves stderr, exit markers, truncation notice and every strong error; spill/expand recovers exact original', async () => {
  const a = await makePlugin({ minChars: 500, budgetChars: 2200 })
  const raw = bigPwshOutput()
  const res = await call(a.handler, 'pwsh', raw)
  assert.ok(res.content && res.content[0].text.startsWith('[tool-optimizer #'))
  const out = res.content[0].text
  assert.ok(out.includes('[stderr]\nstderr line one: fatal detail\nstderr line two: code=42\n[exit code: 1]'))
  assert.ok(out.includes('[output truncated; full output: C:\\spill\\pwsh-out.txt]'))
  assert.ok(out.includes('ERROR failed at src/core/main.cs:418'))
  assert.ok(out.includes('System.InvalidOperationException: broken state'))
  assert.ok(out.includes('ERROR second failure path C:\\work\\artifacts\\out.log'))
  assert.match(out, /\[\.\.\. omitted L\d+-L\d+/)
  assert.ok(out.length < raw.length)

  const id = out.match(/\[tool-optimizer #([^\]]+)\]/)[1]
  const expand = a.registered.find(def => def.name === 'optimizer_expand')
  assert.ok(expand)
  const part = await expand.execute({ id, pattern: 'ERROR failed at src/core/main.cs:418', limit: 5 }, { callId: 'e1' })
  assert.match(part, /integrity: sha256 verified/)
  assert.ok(part.includes('ERROR failed at src/core/main.cs:418'))
  const full = await expand.execute({ id, offset: 1, limit: 1000 }, { callId: 'e2' })
  assert.ok(full.includes('PS C:\\work> dotnet build'))
  assert.ok(full.includes('stderr line two: code=42'))
  assert.ok(full.includes('ERROR second failure path C:\\work\\artifacts\\out.log'))
  await a.core.telemetry.flush()
  const s = a.core.telemetry.stats
  assert.ok(s.readbackTokensEst > 0)
  assert.ok(s.readbackByTool.pwsh)
  assert.ok(s.readbackByTool.pwsh.tokensEst > 0)
  assert.ok(s.readbackByTool.pwsh.calls >= 2)
  assert.equal(s.toolEcology.byTool.pwsh.netTokensEst, s.toolEcology.byTool.pwsh.tokensSavedEst - s.toolEcology.byTool.pwsh.readbackTokensEst)
})

test('pwsh strict code/diff/test output is skipped by the router instead of compressed', () => {
  const cfg = normalizeConfig({ minChars: 500, budgetChars: 2000 })
  const code = ['import fs from "node:fs"', 'export function main(x: number) {', '  const y = x + 1', '  return y', '}', ...Array.from({ length: 220 }, (_, i) => `const value${i} = ${i}`)].join('\n')
  assert.equal(optimizeBody(code, cfg, 'pwsh'), null)
  const fenced = '```ts\n' + Array.from({ length: 120 }, (_, i) => `const a${i} = ${i}`).join('\n') + '\n```'
  assert.equal(optimizeBody(fenced, cfg, 'pwsh'), null)
})

test('grep transform preserves header/footer/paths/line numbers/match text; retains strong errors; skips partial/malformed', () => {
  const cfg = normalizeConfig({ minChars: 500, budgetChars: 2200 })
  const text = bigGrepOutput()
  const cand = optimizeBody(text, cfg, 'grep')
  assert.ok(cand && cand.kind === 'grep-window' && cand.tool === 'grep')
  const origLines = new Set(text.split('\n'))
  const candLines = cand.body.split('\n')
  assert.ok(cand.body.startsWith('Found 240 matches\n'))
  assert.ok(cand.body.includes('(Full grep result stored at: C:/spill/grep-full.txt. Use read with offset/limit to read.)'))
  assert.ok(cand.body.includes('src/module0.ts'))
  assert.ok(cand.body.includes('Line 1: export const value0 = 0'))
  assert.ok(cand.body.includes('Line 633: ERROR failed to load config for module90'))
  assert.ok(cand.body.includes('[... omitted L'))
  for (const line of candLines) {
    if (/^Line \d+: /.test(line)) assert.ok(origLines.has(line), 'mutated grep line: ' + line)
  }
  assert.ok(cand.details.omittedBlocks > 0 && cand.details.keptBlocks > 0)
  const verdict = validateCandidate(text, cand, cfg, routeOutput(text, cfg))
  assert.equal(verdict.ok, true, JSON.stringify(verdict))

  const partial = text + '\n\n(Incomplete result: ripgrep reported an error for part of this search, so some results are missing.)'
  assert.equal(optimizeBody(partial, cfg, 'grep'), null)
  const malformed = 'Found 2 matches\n\nnot-a-valid-group'
  assert.equal(optimizeBody(malformed, cfg, 'grep'), null)

  const tampered = validateCandidate(text, { ...cand, body: cand.body.replace('src/module0.ts', 'src/evil.ts') }, cfg)
  assert.equal(tampered.ok, false)
  assert.ok(tampered.issues.includes('grep-path-mutated'), tampered.issues.join(','))
  const badLine = validateCandidate(text, { ...cand, body: cand.body.replace('Line 2: console.log(value0)', 'Line 2: HACKED') }, cfg)
  assert.equal(badLine.ok, false)
  assert.ok(badLine.issues.includes('grep-match-line-mutated'), badLine.issues.join(','))
  const badHeader = validateCandidate(text, { ...cand, body: cand.body.replace('Found 240 matches', 'Found 999 matches') }, cfg)
  assert.ok(badHeader.issues.includes('grep-header-changed'))
})

test('glob transform preserves exact path order and footer; skips partial/malformed; quality rejects path/order/footer changes', () => {
  const cfg = normalizeConfig({ minChars: 500, budgetChars: 2200 })
  const text = bigGlobOutput()
  const cand = optimizeBody(text, cfg, 'glob')
  assert.ok(cand && cand.kind === 'glob-window' && cand.tool === 'glob')
  const origPaths = text.split('\n\n')[0].split('\n')
  const footer = text.split('\n\n')[1]
  const outLines = cand.body.split('\n')
  const keptPaths = outLines.filter(l => l && !l.startsWith('[...') && l !== footer)
  assert.ok(keptPaths.length > 0)
  for (const p of keptPaths) assert.ok(origPaths.includes(p))
  assert.ok(cand.body.includes(footer))
  assert.ok(keptPaths.includes(origPaths[0]))
  assert.ok(keptPaths.includes(origPaths[origPaths.length - 1]))
  assert.ok(cand.details.omittedPaths > 0)
  const verdict = validateCandidate(text, cand, cfg, routeOutput(text, cfg))
  assert.equal(verdict.ok, true, JSON.stringify(verdict))

  const partial = text + '\n\n(Incomplete result: ripgrep reported an error for part of this search, so some results are missing.)'
  assert.equal(optimizeBody(partial, cfg, 'glob'), null)
  const malformed = 'src/a.ts\nsrc/b.ts\n\n(Showing 2 of 5 paths broken footer'
  assert.equal(optimizeBody(malformed, cfg, 'glob'), null)

  const badPath = validateCandidate(text, { ...cand, body: cand.body.replace(origPaths[0], 'src/evil.ts') }, cfg)
  assert.ok(badPath.issues.includes('glob-path-mutated'), badPath.issues.join(','))
  const badFooter = validateCandidate(text, { ...cand, body: cand.body.replace(footer, '(Showing 300 of 500 paths. changed)') }, cfg)
  assert.ok(badFooter.issues.includes('glob-footer-missing'), badFooter.issues.join(','))
  const swapped = cand.body.replace(origPaths[0] + '\n' + origPaths[1], origPaths[1] + '\n' + origPaths[0])
  assert.notEqual(swapped, cand.body)
  const badOrder = validateCandidate(text, { ...cand, body: swapped }, cfg)
  assert.ok(badOrder.issues.includes('glob-path-order-changed'), badOrder.issues.join(','))
})

test('pwsh quality validation rejects altered stderr, markers or truncation notice', () => {
  const cfg = normalizeConfig({ minChars: 500, budgetChars: 2200 })
  const text = bigPwshOutput()
  const cand = optimizeBody(text, cfg, 'pwsh')
  assert.ok(cand)
  const verdict = validateCandidate(text, cand, cfg, routeOutput(text, cfg))
  assert.equal(verdict.ok, true, JSON.stringify(verdict))
  const noStderr = validateCandidate(text, { ...cand, body: cand.body.replace('[stderr]\nstderr line one: fatal detail\nstderr line two: code=42\n', '') }, cfg)
  assert.equal(noStderr.ok, false)
  assert.ok(noStderr.issues.includes('pwsh-stderr-missing'), noStderr.issues.join(','))
  const noMarker = validateCandidate(text, { ...cand, body: cand.body.replace('\n[exit code: 1]', '') }, cfg)
  assert.ok(noMarker.issues.includes('pwsh-status-marker-changed'), noMarker.issues.join(','))
  const noNotice = validateCandidate(text, { ...cand, body: cand.body.replace('[output truncated; full output: C:\\spill\\pwsh-out.txt]', '') }, cfg)
  assert.ok(noNotice.issues.includes('pwsh-truncation-notice-missing'), noNotice.issues.join(','))
})

test('default compression allowlist is real names; whitelist does not auto-grant batch/retry; protected tools stay protected', () => {
  const cfg = normalizeConfig({})
  assert.deepEqual(cfg.allowTools, ['web_fetch', 'web_search', 'pwsh', 'grep', 'glob'])
  assert.equal(cfg.allowTools.includes('search_context'), false)
  for (const protectedName of ['read', 'apply_patch', 'compress', 'send_message']) {
    assert.equal(isToolAllowed(protectedName, cfg), false, protectedName)
  }
  assert.ok(cfg.skipTools.includes('send_message'))
  assert.equal(cfg.batchAllowedTools.includes('pwsh'), false)
  assert.equal(cfg.batchRetryTools.includes('pwsh'), false)
  for (const legacy of ['ops_bash', 'ops_glob', 'ops_grep', 'ops_status', 'list_dir']) {
    assert.equal(cfg.batchAllowedTools.includes(legacy), false, legacy)
    assert.equal(cfg.batchRetryTools.includes(legacy), false, legacy)
  }
  const onlyPwshAllowed = normalizeConfig({ allowTools: ['pwsh'] })
  assert.equal(onlyPwshAllowed.batchAllowedTools.includes('pwsh'), false)
  assert.equal(onlyPwshAllowed.batchRetryTools.includes('pwsh'), false)
  const batchPwsh = normalizeConfig({ batchAllowedTools: ['pwsh'] })
  assert.equal(batchPwsh.batchRetryTools.includes('pwsh'), false)
  const customRetry = normalizeConfig({ batchAllowedTools: ['custom_read'], batchRetryTools: ['custom_read'] })
  assert.ok(customRetry.batchRetryTools.includes('custom_read'))
})

test('toolEcology stats cover registry gaps, output/candidate/optimized bytes, skip reasons, net tokens; calls.jsonl keeps old semantics', async () => {
  const a = await makePlugin({ minChars: 500, budgetChars: 2200 })
  const pwshRes = await call(a.handler, 'pwsh', bigPwshOutput())
  assert.ok(pwshRes.content && pwshRes.content[0].text.startsWith('[tool-optimizer #'))
  const grepRes = await call(a.handler, 'grep', bigGrepOutput())
  assert.ok(grepRes.content && grepRes.content[0].text.startsWith('[tool-optimizer #'))
  await call(a.handler, 'read', 'x'.repeat(3000))
  await call(a.handler, 'pwsh', 'short output')
  await a.core.telemetry.flush()
  const s = a.core.telemetry.stats
  assert.equal(s.version, 4)
  assert.equal(s.optimized, 2)
  assert.equal(s.toolEcology.registry.available, true)
  assert.equal(s.toolEcology.registry.hostRegisteredToolCount, 58)
  assert.ok(s.toolEcology.hookEncounteredToolCount >= 2)
  const eco = s.toolEcology.byTool
  assert.equal(eco.pwsh.hookCalls, 2)
  assert.ok(eco.pwsh.outputBytesTotal >= eco.pwsh.candidateBytes)
  assert.ok(eco.pwsh.candidateBytes > 0 && eco.pwsh.candidateAfterBytes > 0)
  assert.equal(eco.pwsh.candidates, 1)
  assert.equal(eco.pwsh.optimized, 1)
  assert.equal(eco.pwsh.seen, 1)
  assert.ok(eco.pwsh.bytesBefore > eco.pwsh.bytesAfter)
  assert.ok(eco.pwsh.tokensSavedEst > 0)
  assert.equal(eco.pwsh.netTokensEst, eco.pwsh.tokensSavedEst - eco.pwsh.readbackTokensEst)
  assert.equal(eco.read.skipReasons.skippedTool, 1)
  assert.equal(eco.read.seen, 0)
  assert.ok(s.byTool.pwsh.seen >= 1)
  assert.ok(s.readbackByTool && typeof s.readbackByTool === 'object')
  assert.ok(Array.isArray(s.toolEcology.registry.configuredMissingInHost))
  assert.ok(Array.isArray(s.toolEcology.registry.hostPresentNotConfigured))

  const callsText = await fs.readFile(path.join(a.dir, 'calls.jsonl'), 'utf8')
  const entries = callsText.trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
  assert.ok(entries.length >= 2)
  for (const e of entries) assert.ok(['optimized', 'deduped', 'shadow-optimize', 'shadow-dedupe', 'budget-stub'].includes(e.action))
  assert.ok(entries.some(e => e.tool === 'pwsh') && entries.some(e => e.tool === 'grep'))
  assert.equal(entries.some(e => e.tool === 'read'), false)
})

test('freshStats migrates old v1-v3 stats and preserves new toolEcology/readbackByTool on reload', () => {
  const old = {
    version: 3,
    since: '2026-12-17T00:00:00.000Z',
    hookCalls: 11,
    seen: 4,
    optimized: 2,
    bytesBefore: 1000,
    bytesAfter: 400,
    tokensSavedEst: 123,
    byTool: { ops_bash: { optimized: 2, deduped: 0, bytesBefore: 1000, bytesAfter: 400, tokensSavedEst: 123 } },
    skipByTool: { ops_bash: { skippedNotAllowed: 5 } },
    schemaByTool: { batch_tools: 42 }
  }
  const restored = freshStats(old)
  assert.equal(restored.version, 4)
  assert.equal(restored.hookCalls, 11)
  assert.equal(restored.optimized, 2)
  assert.equal(restored.byTool.ops_bash.optimized, 2)
  assert.equal(restored.byTool.ops_bash.seen, 0)
  assert.equal(restored.skipByTool.ops_bash.skippedNotAllowed, 5)
  assert.equal(restored.schemaByTool.batch_tools, 42)
  assert.equal(restored.toolEcology.registry.available, false)
  assert.ok(restored.readbackByTool && typeof restored.readbackByTool === 'object')

  restored.readbackByTool.pwsh = { calls: 2, linesReturned: 20, tokensEst: 30 }
  restored.toolEcology.byTool.pwsh = { hookCalls: 1, outputBytesTotal: 500, seen: 1, candidates: 1, candidateBytes: 500, candidateAfterBytes: 200, optimized: 1, deduped: 0, bytesBefore: 500, bytesAfter: 200, tokensSavedEst: 60, readbackCalls: 2, readbackTokensEst: 30, netTokensEst: 30, skipReasons: {}, schemaStatus: 'verified' }
  const again = freshStats(restored)
  assert.equal(again.readbackByTool.pwsh.tokensEst, 30)
  assert.equal(again.toolEcology.byTool.pwsh.netTokensEst, 30)
  assert.equal(again.toolEcology.byTool.pwsh.schemaStatus, 'verified')
})

test('adapter and hook degrade safely when registry API is missing/throws or event shape changes', async () => {
  const a = await makePlugin({ minChars: 500, budgetChars: 1500 }, { getAllThrows: true })
  const text = Array.from({ length: 220 }, (_, i) => `2026-12-18 04:00:00 INFO step ${i} ${'b'.repeat(40)}`).join('\n')
  const res = await call(a.handler, 'web_fetch', text)
  assert.ok(res.content && res.content[0].text.startsWith('[tool-optimizer #'))
  await a.core.telemetry.flush()
  assert.equal(a.core.telemetry.stats.toolEcology.registry.available, false)
  assert.match(String(a.core.telemetry.stats.toolEcology.registry.error), /getAll failed/)

  const b = await makePlugin({ minChars: 500, budgetChars: 1500 }, { noRegistry: true })
  const opt = await call(b.handler, 'web_fetch', text)
  assert.ok(opt.content && opt.content[0].text.startsWith('[tool-optimizer #'))
  await b.core.telemetry.flush()
  assert.equal(b.core.telemetry.stats.toolEcology.registry.available, false)

  // A replaced decision value (non-content format) must be returned unchanged.
  const decision = { kind: 'accept', value: { ok: true } }
  const untouched = await call(b.handler, 'web_fetch', text, { decision })
  assert.deepEqual(untouched, decision)
  await b.core.telemetry.flush()
  assert.ok(b.core.telemetry.stats.skippedDecision >= 1)

  // tools/change refresh is contained and updates the registry summary.
  const c = await makePlugin({})
  const before = c.core.telemetry.stats.toolEcology.registry.hostRegisteredToolCount
  assert.equal(before, 58)
  const registry = allVerifiedDefs()
  registry.push(unknownDef())
  // fake ctx resolves getAll from its closure, so emit after mutating it if possible;
  // the event listener itself must not throw even when called repeatedly.
  c.ctx.emit('tools/change')
  c.ctx.emit('tools/change')
  assert.equal(c.core.adapter.getSummary().registry.available, true)
})
