import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { optimizeBody, estimateTokens, utf8Bytes, flattenPlainText, stableStringify } from '../local-plugins/dsh-tool-optimizer/lib/optimize.js'

const ROOT = 'C:/Users/<user>/.dsh/sessions'
const SKIP = new Set(['read', 'write', 'edit', 'apply_patch', 'read_image'])
const STRONG_RE = /(?:\b(?:ERROR|FATAL|CRITICAL|PANIC|SEVERE)\b|\bTraceback \(most recent call last\)|(?:^|\s)(?:Error|Exception|FAILED|FAIL|AssertionError|TypeError|SyntaxError|ReferenceError|RangeError):|\b(?:错误|失败|异常|报错|超时|拒绝)\b)/
const ERROR_RE = /(?:\berror\b|\b(?:fail|failed|failure|exception|fatal|panic|traceback|timeout|timed out|denied|refused|segfault|assert(?:ion)?|not found|no such file)\b|错误|失败|异常|超时|拒绝|报错)/i

function listSessions() {
  const out = []
  for (const d of fs.readdirSync(ROOT, { withFileTypes: true }).filter(d => d.isDirectory())) {
    for (const sub of fs.readdirSync(path.join(ROOT, d.name), { withFileTypes: true })) {
      if (!sub.isDirectory()) continue
      const f = path.join(ROOT, d.name, sub.name, 'session.v4.jsonl.zstd')
      if (fs.existsSync(f)) out.push({ id: sub.name, file: f, size: fs.statSync(f).size })
    }
  }
  return out
}
function* frames(buf) {
  const offs = []
  for (let i = 0; i < buf.length - 4; i++) if (buf[i] === 0x28 && buf[i + 1] === 0xB5 && buf[i + 2] === 0x2F && buf[i + 3] === 0xFD) offs.push(i)
  offs.push(buf.length)
  for (let k = 0; k < offs.length - 1; k++) { try { yield zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1])).toString('utf8') } catch {} }
}
function readSession(s) {
  const buf = fs.readFileSync(s.file)
  let carry = ''
  const calls = new Map(); const recs = []
  for (const chunk of frames(buf)) {
    const lines = (carry + chunk).split('\n'); carry = lines.pop() || ''
    for (const line of lines) {
      if (!line.trim()) continue
      let o; try { o = JSON.parse(line) } catch { continue }
      if (o.type === 'tool/call') calls.set(o.data.callId, { name: o.data.name, args: o.data.arguments })
      else if (o.type === 'tool/result') {
        const m = o.data?.message || {}
        const cid = m.toolCallId || m.source?.callId || o.data?.callId
        const call = calls.get(cid)
        const text = flattenPlainText(m.content)
        recs.push({
          ts: o.time, tool: call?.name || 'unknown',
          argsKey: stableStringify((() => { try { return JSON.parse(call?.args ?? 'null') } catch { return call?.args ?? null } })()),
          isError: Boolean(m.isError || o.data?.isError || m.error),
          text: text === undefined ? null : text, bytes: text === undefined ? 0 : utf8Bytes(text), tok: text === undefined ? 0 : estimateTokens(text)
        })
      }
    }
  }
  return { id: s.id, recs }
}

function simulate(sessions, cfg) {
  const st = { cfg, optimized: 0, deduped: 0, gateRejected: 0, lossyOptimized: 0, losslessOptimized: 0,
    tokBeforeAll: 0, tokAfterAll: 0, optTokBefore: 0, optTokAfter: 0, dedupeTokSaved: 0,
    errorLinesTotal: 0, errorLinesKept: 0, strongTotal: 0, strongKept: 0, truncatedTokOmitted: 0, byTool: {} }
  for (const s of sessions) {
    const seen = new Map()
    for (const r of s.recs) {
      if (r.text === null) continue
      const text = r.text, beforeBytes = r.bytes, beforeTok = r.tok
      st.tokBeforeAll += beforeTok
      let afterText = text, afterTok = beforeTok, state = 'unchanged'
      if (!SKIP.has(r.tool) && text.length <= cfg.maxSpillBytes) {
        const minChars = r.isError ? cfg.errorMinChars : cfg.minChars
        if (text.length >= minChars) {
          let deduped = false
          if (cfg.dedupe && !r.isError && text.length >= Math.max(500, cfg.minSavingChars * 2)) {
            const fp = crypto.createHash('sha256').update(s.id + '\0' + r.tool + '\0' + r.argsKey + '\0' + text, 'utf8').digest('hex')
            const prev = seen.get(fp)
            if (prev && r.ts - prev.ts <= cfg.dedupeTtlMs) {
              const stub = '[tool-optimizer #o1abc] 重复输出已折叠：与 12s 前 ops_bash 的输出逐字节相同（原 12345B，已省略避免重复占用上下文）。完整原文：' + 'X'.repeat(80) + '（Use read with offset/limit, or grep on this path.）。若需要最新结果，请重新调用 ' + r.tool + '。'
              const sb = utf8Bytes(stub), stk = estimateTokens(stub)
              if (sb <= beforeBytes - cfg.minSavingChars && stk < beforeTok) {
                prev.ts = r.ts; st.deduped++; st.dedupeTokSaved += beforeTok - stk; afterText = stub; afterTok = stk; state = 'deduped'; deduped = true
              }
            } else {
              seen.set(fp, { ts: r.ts })
              if (seen.size > 800) for (const k of seen.keys()) { seen.delete(k); if (seen.size <= 400) break }
            }
          }
          if (!deduped) {
            const cand = optimizeBody(text, cfg)
            if (cand) {
              const approxAfterBytes = utf8Bytes(cand.body) + 280
              const gate = approxAfterBytes <= beforeBytes * cfg.keepRatioMax && beforeBytes - approxAfterBytes >= cfg.minSavingChars && estimateTokens(cand.body) + 90 < beforeTok
              if (gate) {
                const finalText = 'X'.repeat(260) + cand.body
                const fb = utf8Bytes(finalText), ft = estimateTokens(finalText)
                if (fb <= beforeBytes * cfg.keepRatioMax && beforeBytes - fb >= cfg.minSavingChars && ft < beforeTok) {
                  state = 'optimized'; afterText = finalText; afterTok = ft
                  st.optimized++; st.optTokBefore += beforeTok; st.optTokAfter += ft
                  if (cand.lossless) st.losslessOptimized++; else { st.lossyOptimized++; st.truncatedTokOmitted += beforeTok - ft }
                  if (cand.kind.includes('window')) {
                    const errs = text.split('\n').filter(l => ERROR_RE.test(l) && l.trim().length > 0)
                    if (errs.length) {
                      st.errorLinesTotal += errs.length
                      for (const el of errs) { const p = el.trim().slice(0, Math.min(40, el.trim().length)); if (p.length >= 8 && cand.body.includes(p)) st.errorLinesKept++ }
                      const strong = text.split('\n').filter(l => STRONG_RE.test(l) && l.trim().length > 0)
                      st.strongTotal += strong.length
                      for (const el of strong) { const p = el.trim().slice(0, Math.min(40, el.trim().length)); if (p.length >= 8 && cand.body.includes(p)) st.strongKept++ }
                    }
                  }
                } else st.gateRejected++
              } else st.gateRejected++
            }
          }
        }
      }
      if (state === 'unchanged') afterTok = beforeTok
      st.tokAfterAll += afterTok
      const t = st.byTool[r.tool] ||= { calls: 0, opt: 0, dedupe: 0, tokSaved: 0 }
      t.calls++; t.tokSaved += Math.max(0, beforeTok - afterTok)
      if (state === 'optimized') t.opt++; else if (state === 'deduped') t.dedupe++
    }
  }
  return st
}

const sessions = []
for (const s of listSessions().sort((a, b) => b.size - a.size)) {
  if (s.size > 25_000_000) continue
  try { sessions.push(readSession(s)) } catch (e) { console.error('read fail', s.id, e.message) }
}
const allRecs = sessions.flatMap(s => s.recs)
const textRecs = allRecs.filter(r => r.text !== null)
// distributions
const buckets = [[0,1500],[1500,4000],[4000,8000],[8000,16000],[16000,32000],[32000,64000],[64000,Infinity]]
const dist = buckets.map(([a,b]) => {
  const rs = textRecs.filter(r => r.text.length >= a && r.text.length < b)
  return { range: `${a}-${b === Infinity ? 'inf' : b}`, results: rs.length, tok: rs.reduce((x,r)=>x+r.tok,0) }
})
console.log('sessions read:', sessions.length, 'toolResults:', allRecs.length, 'textRecs:', textRecs.length, 'nonText:', allRecs.length - textRecs.length)
console.log('size distribution:', JSON.stringify(dist))
const toolTotals = {}
for (const r of textRecs) { const t = toolTotals[r.tool] ||= { calls: 0, tok: 0 }; t.calls++; t.tok += r.tok }
console.log('top tools by tokens:', JSON.stringify(Object.entries(toolTotals).sort((a,b)=>b[1].tok-a[1].tok).slice(0,8)))

const base = { dedupe: true, dedupeTtlMs: 600000, errorMinChars: 4000, maxSpillBytes: 4000000, denoise: true, jsonCompact: true, jsonTable: true }
const configs = {
  'C0 default (12000/1500/600/.75)': { ...base, budgetChars: 12000, minChars: 1500, minSavingChars: 600, keepRatioMax: 0.75, headLines: 110, tailLines: 50, maxErrorLines: 40, maxLineChars: 400 },
  'C1 moderate (10000/900/350/.80)': { ...base, budgetChars: 10000, minChars: 900, minSavingChars: 350, keepRatioMax: 0.80, headLines: 90, tailLines: 40, maxErrorLines: 35, maxLineChars: 360 },
  'C2 mid (8000/700/300/.80)': { ...base, budgetChars: 8000, minChars: 700, minSavingChars: 300, keepRatioMax: 0.80, headLines: 80, tailLines: 35, maxErrorLines: 30, maxLineChars: 320 },
  'C2 default-new (8000/1500/300/.80)': { ...base, budgetChars: 8000, minChars: 1500, minSavingChars: 300, keepRatioMax: 0.80, headLines: 80, tailLines: 35, maxErrorLines: 30, maxLineChars: 320 },
  'C2b (8000/1500/400/.80)': { ...base, budgetChars: 8000, minChars: 1500, minSavingChars: 400, keepRatioMax: 0.80, headLines: 80, tailLines: 35, maxErrorLines: 30, maxLineChars: 320 },
  'C3b (6000/1200/350/.82)': { ...base, budgetChars: 6000, minChars: 1200, minSavingChars: 350, keepRatioMax: 0.82, headLines: 65, tailLines: 30, maxErrorLines: 25, maxLineChars: 300 },
  'C4b (5000/1000/250/.85)': { ...base, budgetChars: 5000, minChars: 1000, minSavingChars: 250, keepRatioMax: 0.85, headLines: 55, tailLines: 25, maxErrorLines: 25, maxLineChars: 260 },
  'C3 aggressive (5000/500/200/.85)': { ...base, budgetChars: 5000, minChars: 500, minSavingChars: 200, keepRatioMax: 0.85, headLines: 60, tailLines: 25, maxErrorLines: 25, maxLineChars: 280 },
  'C4 very aggressive (3000/400/150/.9)': { ...base, budgetChars: 3000, minChars: 400, minSavingChars: 150, keepRatioMax: 0.9, headLines: 45, tailLines: 20, maxErrorLines: 20, maxLineChars: 240 }
}
const summary = []
for (const [name, cfg] of Object.entries(configs)) {
  const r = simulate(sessions, cfg)
  const row = {
    config: name, optimized: r.optimized, deduped: r.deduped, lossless: r.losslessOptimized, lossy: r.lossyOptimized,
    tokSavedTotal: r.tokBeforeAll - r.tokAfterAll, tokSavedPct: +(100 * (1 - r.tokAfterAll / Math.max(1, r.tokBeforeAll))).toFixed(2),
    optTokPct: +(100 * (1 - r.optTokAfter / Math.max(1, r.optTokBefore))).toFixed(1),
    errorKept: `${r.errorLinesKept}/${r.errorLinesTotal}`, strongKept: `${r.strongKept}/${r.strongTotal}`,
    topTools: Object.entries(r.byTool).filter(([,v])=>v.tokSaved>0).sort((a,b)=>b[1].tokSaved-a[1].tokSaved).slice(0,5).map(([k,v])=>`${k}:${v.opt}opt/${Math.round(v.tokSaved)}tok`)
  }
  summary.push(row)
  console.log(name, JSON.stringify(row))
}
fs.writeFileSync('F:/workspace/token-audit/sweep-results.json', JSON.stringify({ sessions: sessions.length, totalTextRecs: textRecs.length, totalTok: textRecs.reduce((a,r)=>a+r.tok,0), dist, summary }, null, 2))
