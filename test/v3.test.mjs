import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'
import { normalizeConfig } from '../lib/config.js'
import { optimizeBody, tryJsonCompact, denoise, flattenPlainText, utf8Bytes } from '../lib/optimize.js'
import { classifyOutput, isToolAllowed, isSecretLike } from '../lib/policy.js'
import { createBatchToolDefinition } from '../lib/batch-tool.js'
import { createSpiller } from '../lib/spill.js'

function bigLog(lines, errAt) {
  const out = []
  for (let i = 0; i < lines; i++) {
    if (i === errAt) out.push(`2026-12-16 02:00:00 ERROR failed to connect: timeout at step ${i}`)
    else out.push(`2026-12-16 02:00:00 INFO step ${i} ok payload=${'x'.repeat(50)}`)
  }
  return out.join('\n')
}

async function setup(raw = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolopt-v3-'))
  const cfg = {
    batchTool: false,
    expandTool: false,
    ...raw,
    spillDir: raw.spillDir || path.join(dir, 'spill'),
    statsFile: raw.statsFile || path.join(dir, 'stats.json'),
    callLogFile: raw.callLogFile || path.join(dir, 'calls.jsonl'),
    batchLogFile: raw.batchLogFile || path.join(dir, 'batch-calls.jsonl')
  }
  const listeners = {}
  const registered = []
  const ctx = {
    on(event, fn) { listeners[event] = fn },
    get() { return undefined },
    logger: { info() {}, warn() {} },
    effect() {},
    tools: {
      register(def) { registered.push(def) },
      execute: async () => ({ results: [], additionalContexts: [], concluded: false })
    }
  }
  const core = apply(ctx, cfg)
  return { dir, cfg: core.cfg, core, handler: listeners['tools/post-execute'], registered, ctx }
}

async function call(handler, name, text, opts = {}) {
  const exec = {
    name, arguments: opts.args || { cmd: 'echo hi' }, callId: opts.callId || 'c1',
    agent: { session: { header: { id: opts.sessionId || 'sess-v3' } } }
  }
  const content = opts.content || [{ type: 'text', text }]
  const result = { content, isError: Boolean(opts.isError) }
  return handler(exec, result, async () => opts.decision || ({ kind: 'accept' }))
}

async function flushStats(core) {
  await core.telemetry.flush()
}

test('default config: allowlist-first, safe batch list, batch_tools skipped, error results preserved', () => {
  const cfg = normalizeConfig({})
  assert.deepEqual(cfg.allowTools, ['web_fetch', 'web_search', 'pwsh', 'grep', 'glob'])
  assert.equal(cfg.allowAllTools, false)
  assert.equal(cfg.optimizeErrorResults, false)
  assert.ok(cfg.skipTools.includes('batch_tools'))
  assert.ok(cfg.batchAllowedTools.includes('read'))
  assert.ok(!cfg.batchAllowedTools.includes('ops_bash'))
  assert.ok(!cfg.batchAllowedTools.includes('write'))
  assert.equal(isToolAllowed('ops_bash', cfg), false)
  assert.equal(isToolAllowed('web_fetch', cfg), true)
  assert.equal(isToolAllowed('read', cfg), false)
  assert.equal(isToolAllowed('git_diff', normalizeConfig({ allowAllTools: true })), false)
  assert.equal(isToolAllowed('test_runner', normalizeConfig({ allowAllTools: true })), false)
  assert.equal(isToolAllowed('config_get', normalizeConfig({ allowAllTools: true })), false)
})

test('default allowlist skips ops_bash, optimizes web_fetch, and per-tool override can opt in', async () => {
  const a = await setup()
  const log = bigLog(600, 333)
  const blocked = await call(a.handler, 'ops_bash', log)
  assert.equal(blocked.content, undefined)
  const allowed = await call(a.handler, 'web_fetch', log)
  assert.ok(allowed.content && allowed.content[0].text.startsWith('[tool-optimizer #'))
  await flushStats(a.core)
  assert.equal(a.core.telemetry.stats.skippedNotAllowed, 1)
  assert.equal(a.core.telemetry.stats.optimized, 1)

  const b = await setup({ toolOverrides: { ops_bash: { enabled: true } } })
  const optIn = await call(b.handler, 'ops_bash', log)
  assert.ok(optIn.content && optIn.content[0].text.startsWith('[tool-optimizer #'))
})

test('batch_tools output itself is never re-optimized', async () => {
  const { handler, core } = await setup({ allowAllTools: true })
  const decision = await call(handler, 'batch_tools', bigLog(600, 333))
  assert.equal(decision.content, undefined)
  await flushStats(core)
  assert.equal(core.telemetry.stats.skippedTool, 1)
})

test('output classification routes code/diff/config/test output to strict', () => {
  assert.equal(classifyOutput('diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@').mode, 'strict')
  assert.equal(classifyOutput('import fs from "node:fs"\nexport function f(x) {\n  const y = x + 1\n  return y\n}\n').mode, 'strict')
  assert.equal(classifyOutput('not ok 1 - failing test\nexpected: 1\nreceived: 2\n').mode, 'strict')
  assert.equal(classifyOutput('{"a":1,"b":[2,3]}').mode, 'structured')
  assert.equal(classifyOutput('2026-12-16 02:00:00 INFO step 1 ok\n2026-12-16 02:00:01 INFO done').mode, 'log')
  assert.equal(classifyOutput('just a plain human sentence about a result').mode, 'text')
})

test('optimizeBody refuses strict code/diff outputs entirely (no window)', () => {
  const cfg = normalizeConfig({ allowAllTools: true })
  const code = ['import fs from "node:fs"', 'export function main(x) {', '  const y = x + 1', '  return y', '}', ...Array.from({ length: 600 }, (_, i) => `const v${i} = ${i}`)].join('\n')
  assert.equal(optimizeBody(code, cfg), null)
  const diff = 'diff --git a/a b/a\n--- a/a\n+++ b/b\n@@ -1,3 +1,3 @@\n' + Array.from({ length: 500 }, (_, i) => `-old ${i}\n+new ${i}`).join('\n')
  assert.equal(optimizeBody(diff, cfg), null)
})

test('JSON raw minify preserves unsafe integers, -0 and duplicate keys exactly', () => {
  const raw = '{\n  "id": 9007199254740993,\n  "negZero": -0,\n  "dup": 1,\n  "dup": 2\n}'
  const c = tryJsonCompact(raw, { jsonTable: true })
  assert.ok(c)
  assert.equal(c.kind, 'json-min')
  assert.equal(c.lossiness, 'lossless')
  assert.equal(c.text, '{"id":9007199254740993,"negZero":-0,"dup":1,"dup":2}')
})

test('JSON table is skipped for unsafe numbers but lossless raw minify still applies', () => {
  const unsafeRows = Array.from({ length: 20 }, (_, i) => `{"id": 9007199254740993, "idx": ${i}, "name": "row ${i}"}`)
  const raw = '[\n' + unsafeRows.join(',\n') + '\n]'
  const c = tryJsonCompact(raw, { jsonTable: true })
  assert.ok(c)
  assert.equal(c.kind, 'json-min')
  assert.ok(c.text.includes('9007199254740993'))
  const dupRows = Array.from({ length: 20 }, (_, i) => `{"id": 1, "id": 2, "idx": ${i}}`)
  const raw2 = '[\n' + dupRows.join(',\n') + '\n]'
  const c2 = tryJsonCompact(raw2, { jsonTable: true })
  assert.ok(c2)
  assert.equal(c2.kind, 'json-min')
  assert.ok(c2.text.includes('{"id":1,"id":2,'))
})

test('denoise reports normalization vs truncation and never falsely claims lossless', () => {
  const ansiOnly = denoise('\x1b[31mred\x1b[0m\nline2')
  assert.equal(ansiOnly.folded, 0)
  assert.equal(ansiOnly.lossiness, 'lossy_normalization')
  const folded = denoise('same-line-value\n'.repeat(6))
  assert.equal(folded.lossiness, 'lossy_truncation')
  const unchanged = denoise('plain text')
  assert.equal(unchanged.lossiness, 'lossless')
})

test('multiple text blocks are not concatenated or optimized', async () => {
  const { handler, core } = await setup({ allowAllTools: true })
  const decision = await call(handler, 'ops_bash', null, {
    content: [{ type: 'text', text: bigLog(600, 333) }, { type: 'text', text: 'second block' }]
  })
  assert.equal(decision.content, undefined)
  await flushStats(core)
  assert.equal(core.telemetry.stats.skippedNonText, 1)
  assert.equal(flattenPlainText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), undefined)
})

test('maxSpillBytes is enforced on UTF-8 bytes, not JavaScript string length', async () => {
  const { handler, core } = await setup({ allowAllTools: true, maxSpillBytes: 1000, minChars: 300 })
  const text = '中'.repeat(400) // 400 chars, 1200 UTF-8 bytes
  assert.ok(text.length < 1000 && utf8Bytes(text) > 1000)
  const decision = await call(handler, 'ops_bash', text)
  assert.equal(decision.content, undefined)
  await flushStats(core)
  assert.equal(core.telemetry.stats.skippedTooLarge, 1)
})

test('error tool results are skipped by default (debugging info preserved)', async () => {
  const { handler, core } = await setup({ allowAllTools: true })
  const decision = await call(handler, 'ops_bash', bigLog(600, 333), { isError: true })
  assert.equal(decision.content, undefined)
  await flushStats(core)
  assert.equal(core.telemetry.stats.skippedErrorResult, 1)
})

test('window samples the omitted middle and header gives an executable readback range', async () => {
  const { handler, core } = await setup({ allowAllTools: true })
  const lines = []
  for (let i = 0; i < 600; i++) {
    if (i === 300) lines.push('2026-12-16 02:00:00 INFO KEY_FACT_XYZ selected profile=balanced')
    else if (i === 450) lines.push('2026-12-16 02:00:00 INFO exit code: 0')
    else lines.push(`2026-12-16 02:00:00 INFO step ${i} ok payload=${'x'.repeat(50)}`)
  }
  const log = lines.join('\n')
  const decision = await call(handler, 'ops_bash', log)
  assert.ok(decision.content && decision.content[0].text.startsWith('[tool-optimizer #'))
  const out = decision.content[0].text
  assert.ok(out.includes('有损截断'))
  assert.ok(out.includes('[... middle samples'))
  assert.ok(out.includes('[... important lines kept'))
  assert.ok(out.includes('exit code: 0') || out.includes('L451:'))
  assert.ok(out.includes('已省略原文 L') && out.includes('回读：') && out.includes('read offset='))
  const m = out.match(/已省略原文 L(\d+)-L(\d+)/)
  assert.ok(m)
  const start = Number(m[1]), end = Number(m[2])
  assert.ok(start <= 301 && end >= 301, `range ${start}-${end} should include L301`)
  const locator = out.split('完整原文：')[1].split('（')[0].split('\n')[0]
  const spilled = await fs.readFile(locator, 'utf8')
  assert.equal(spilled, log)
  const spilledLine = spilled.split('\n')[300]
  assert.ok(spilledLine.includes('KEY_FACT_XYZ'))
  await flushStats(core)
  assert.equal(core.telemetry.stats.lossyTruncated, 1)
})

test('preservePatterns and secret-like outputs skip optimization and never spill', async () => {
  const a = await setup({ allowAllTools: true, preservePatterns: ['DO-NOT-TOUCH'] })
  const logWithPattern = bigLog(600, 333) + '\n2026-12-16 02:00:00 INFO DO-NOT-TOUCH marker'
  const d1 = await call(a.handler, 'ops_bash', logWithPattern)
  assert.equal(d1.content, undefined)
  await flushStats(a.core)
  assert.equal(a.core.telemetry.stats.skippedPolicy, 1)

  const b = await setup({ allowAllTools: true })
  const logWithSecret = bigLog(600, 333) + '\n2026-12-16 02:00:00 INFO token=ghp_' + 'a'.repeat(30)
  const d2 = await call(b.handler, 'ops_bash', logWithSecret)
  assert.equal(d2.content, undefined)
  await flushStats(b.core)
  assert.equal(b.core.telemetry.stats.skippedPolicy, 1)
  assert.equal(isSecretLike('token=ghp_' + 'a'.repeat(30)), true)
})

test('spill cleanup removes expired files and enforces total size quota', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolopt-spill-'))
  const spillDir = path.join(dir, 'spill')
  await fs.mkdir(path.join(spillDir, 'sess'), { recursive: true })
  const oldFile = path.join(spillDir, 'sess', 'old.txt')
  const newFile = path.join(spillDir, 'sess', 'new.txt')
  await fs.writeFile(oldFile, 'a'.repeat(100))
  await fs.writeFile(newFile, 'b'.repeat(100))
  const oldTime = new Date(Date.now() - 10000)
  await fs.utimes(oldFile, oldTime, oldTime)
  const spiller = createSpiller({}, {
    spillDir, spillRetentionMs: 1000, maxSpillTotalBytes: 100000, spillCleanupIntervalMs: 0
  })
  const r1 = await spiller.cleanup({ force: true })
  assert.equal(r1.removed, 1)
  await assert.rejects(fs.access(oldFile))
  await fs.access(newFile)

  // quota test: both fresh, maxTotal fits only one
  const oldFile2 = path.join(spillDir, 'sess', 'old2.txt')
  await fs.writeFile(oldFile2, 'c'.repeat(100))
  const older = new Date(Date.now() - 5000)
  await fs.utimes(oldFile2, older, older)
  const spiller2 = createSpiller({}, {
    spillDir, spillRetentionMs: 100000, maxSpillTotalBytes: 150, spillCleanupIntervalMs: 0
  })
  const r2 = await spiller2.cleanup({ force: true })
  assert.ok(r2.removed >= 1)
  assert.ok(r2.totalBytes <= 150)
})

test('batch_tools default allowlist rejects ops_bash/write and accepts read', async () => {
  let executed = 0
  const ctx = {
    tools: {
      execute: async req => {
        executed++
        return { results: req.calls.map(c => ({ callId: c.id, result: { content: [{ type: 'text', text: 'ok ' + c.name }] } })), additionalContexts: [], concluded: false }
      }
    }
  }
  const def = createBatchToolDefinition(normalizeConfig({ batchTool: true }), ctx)
  const exec = { callId: 'c1', signal: new AbortController().signal }
  const out = await def.execute({ calls: [{ tool: 'ops_bash', arguments: { cmd: 'rm -rf x' } }] }, exec)
  assert.ok(out.includes('rejected') && out.includes('not in batchAllowedTools'))
  assert.equal(executed, 0)
  const out2 = await def.execute({ calls: [{ tool: 'write', arguments: {} }] }, exec)
  assert.ok(out2.includes('rejected'))
  const out3 = await def.execute({ calls: [{ tool: 'read', arguments: { file_path: 'a.txt' } }] }, exec)
  assert.ok(out3.includes('read -> OK') || out3.includes('read -> OK'))
  assert.equal(executed, 1)
})

test('batch_tools recovers partial results and forwards contexts when host throws a batch error', async () => {
  const deferred = []
  let concluded = false
  const callsSeen = []
  const ctx = {
    tools: {
      execute: async req => {
        callsSeen.push(req)
        const err = new Error('batch aborted after partial completion')
        err.results = [{ callId: req.calls[0].id, result: { content: [{ type: 'text', text: 'first ok content' }] } }]
        err.additionalContexts = [{ role: 'user', content: [{ type: 'text', text: 'partial ctx' }] }]
        err.concluded = true
        throw err
      }
    }
  }
  const audit = []
  const tracks = []
  const def = createBatchToolDefinition(
    normalizeConfig({ batchAllowedTools: ['read', 'web_fetch'] }),
    ctx,
    (field, delta) => tracks.push([field, delta]),
    { noteBatch: e => audit.push(e) }
  )
  const exec = {
    callId: 'call_part', signal: new AbortController().signal, agent: { id: 'a' }, toolStep: { token: 1 },
    deferContext(m) { deferred.push(m) }, concludeTurn() { concluded = true }
  }
  const out = await def.execute({
    calls: [
      { tool: 'read', arguments: { file_path: 'a' } },
      { tool: 'web_fetch', arguments: { url: 'https://example.com' } }
    ]
  }, exec)
  assert.ok(callsSeen[0].signal === exec.signal)
  assert.ok(out.includes('partial results recovered'))
  assert.ok(out.includes('## [1] read -> OK'))
  assert.ok(out.includes('first ok content'))
  assert.ok(out.includes('## [2] web_fetch -> MISSING RESULT'))
  assert.equal(deferred.length, 1)
  assert.equal(concluded, true)
  assert.ok(tracks.some(([f]) => f === 'batchPartialErrors'))
  const entry = audit[audit.length - 1]
  assert.equal(entry.status, 'partial_error')
  assert.equal(entry.total, 2)
  assert.equal(entry.ok, 1)
  assert.equal(entry.missing, 1)
  assert.equal(entry.partialRecovered, true)
  assert.equal(entry.calls[0].status, 'ok')
  assert.equal(entry.calls[1].status, 'missing')
  assert.ok(!JSON.stringify(entry).includes('first ok content'))
})

test('batch_tools marks non-text results and does not fabricate text content', async () => {
  const tracks = []
  const audit = []
  const ctx = {
    tools: {
      execute: async req => ({
        results: req.calls.map(c => ({ callId: c.id, result: { content: [{ type: 'image', data: 'abc' }] } })),
        additionalContexts: [], concluded: false
      })
    }
  }
  const def = createBatchToolDefinition(
    normalizeConfig({ batchAllowedTools: ['read'] }), ctx,
    (f, d) => tracks.push([f, d]), { noteBatch: e => audit.push(e) }
  )
  const out = await def.execute({ calls: [{ tool: 'read', arguments: {} }] }, { callId: 'c2', signal: new AbortController().signal })
  assert.ok(out.includes('NON-TEXT'))
  assert.ok(out.includes('call the tool directly'))
  assert.ok(tracks.some(([f]) => f === 'batchNonTextResults'))
  const entry = audit[audit.length - 1]
  assert.equal(entry.nonText, 1)
  assert.equal(entry.calls[0].status, 'non_text')
})

test('batch audit is persisted as metadata-only JSONL through telemetry', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolopt-batchlog-'))
  const listeners = {}
  const registered = []
  const ctx = {
    on(e, fn) { listeners[e] = fn },
    get() {}, logger: { info() {}, warn() {} }, effect() {},
    tools: {
      register(def) { registered.push(def) },
      execute: async req => ({
        results: req.calls.map(c => ({ callId: c.id, result: { content: [{ type: 'text', text: 'secret-body-not-in-audit' }] } })),
        additionalContexts: [], concluded: false
      })
    }
  }
  const core = apply(ctx, {
    batchTool: true, expandTool: false, allowAllTools: true, batchAllowedTools: ['read'],
    spillDir: path.join(dir, 'spill'), statsFile: path.join(dir, 'stats.json'),
    callLogFile: path.join(dir, 'calls.jsonl'), batchLogFile: path.join(dir, 'batch-calls.jsonl')
  })
  assert.equal(registered.length, 1)
  await registered[0].execute({ calls: [{ tool: 'read', arguments: { file_path: 'a' } }] }, { callId: 'c9', signal: new AbortController().signal })
  await core.telemetry.flush()
  const lines = (await fs.readFile(path.join(dir, 'batch-calls.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(lines.length, 1)
  assert.equal(lines[0].status, 'ok')
  assert.equal(lines[0].total, 1)
  assert.ok(lines[0].batchId)
  assert.ok(lines[0].calls[0].callId)
  assert.equal(lines[0].calls[0].tool, 'read')
  assert.equal(lines[0].calls[0].status, 'ok')
  assert.ok(!JSON.stringify(lines[0]).includes('secret-body-not-in-audit'))
})
