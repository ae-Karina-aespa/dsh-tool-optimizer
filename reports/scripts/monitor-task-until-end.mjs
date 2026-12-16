// Watch the active DSH task until turn/end appears, then report optimizer savings.
// Reads session log (multi-frame zstd) + optimizer stats. Read-only.
import fs from 'node:fs'
import zlib from 'node:zlib'

const SESSION_DIR = 'C:/Users/<user>/.dsh/sessions/--F-deepseek--'
const SESSION_ID = 'session-73262617-70ad-4e35-a586-a1bb904266de'
const LOG = SESSION_DIR + '/' + SESSION_ID + '/session.v4.jsonl.zstd'
const STATS = 'C:/Users/<user>/.dsh/tool-optimizer/stats.json'
const OUT = 'F:/workspace/token-audit/data/task-end-report.json'
const INTERVAL_MS = 5000
const MAX_TICKS = 720 // 60 min safety cap

function readStats() {
  try { return JSON.parse(fs.readFileSync(STATS, 'utf8')) } catch { return null }
}
function readSession() {
  const b = fs.readFileSync(LOG)
  const offs = []
  for (let i = 0; i < b.length - 4; i++)
    if (b[i] === 0x28 && b[i + 1] === 0xb5 && b[i + 2] === 0x2f && b[i + 3] === 0xfd) offs.push(i)
  offs.push(b.length)
  let carry = ''
  let turnStart = 0, turnEnd = 0, toolResults = 0, markers = 0, lastTime = 0, lastSeq = 0
  for (let k = 0; k < offs.length - 1; k++) {
    let t
    try { t = zlib.zstdDecompressSync(b.subarray(offs[k], offs[k + 1])).toString('utf8') } catch { continue }
    const lines = (carry + t).split('\n'); carry = lines.pop() || ''
    for (const line of lines) {
      if (!line.trim()) continue
      if (line.includes('[tool-optimizer #')) markers++
      let o
      try { o = JSON.parse(line) } catch { continue }
      if (o.type === 'turn/start') turnStart++
      if (o.type === 'turn/end') turnEnd++
      if (o.type === 'tool/result') toolResults++
      if (o.time > lastTime) { lastTime = o.time; lastSeq = o.seq }
    }
  }
  return { turnStart, turnEnd, toolResults, markers, lastTime, lastSeq, fileSize: b.length }
}

const baseline = readStats()
const baseSession = readSession()
console.log('BASELINE ' + new Date().toLocaleString('zh-CN') + ' ' + JSON.stringify({
  stats: baseline && { hookCalls: baseline.hookCalls, optimized: baseline.optimized, saved: baseline.tokensSavedEst },
  session: { turnStart: baseSession.turnStart, turnEnd: baseSession.turnEnd, markers: baseSession.markers, lastSeq: baseSession.lastSeq },
}))

let ticks = 0
let lastSignature = ''
const timer = setInterval(() => {
  ticks++
  let s, sess
  try { s = readStats(); sess = readSession() } catch (e) {
    console.log('TICK ' + ticks + ' read error: ' + e.message)
    return finishIfNeeded()
  }
  const signature = sess.lastSeq + ':' + (s && s.hookCalls)
  const changed = signature !== lastSignature
  if (changed) {
    console.log('TICK ' + ticks + ' ' + new Date().toLocaleTimeString('zh-CN') +
      ' turnEnd=' + sess.turnEnd + '/' + sess.turnStart +
      ' toolResults=' + sess.toolResults + ' markers=' + sess.markers +
      ' hookCalls=' + (s && s.hookCalls) + ' optimized=' + (s && s.optimized) +
      ' saved=' + (s && s.tokensSavedEst))
    lastSignature = signature
  }
  finishIfNeeded(s, sess)

  function finishIfNeeded(st, se) {
    const stats = st || readStats()
    const session = se || readSession()
    const done = session.turnEnd >= session.turnStart && session.turnStart > 0
    if (done || ticks >= MAX_TICKS) {
      clearInterval(timer)
      const report = {
        finishedAt: new Date().toISOString(),
        reason: done ? 'turn/end observed' : 'safety cap reached (task may still run)',
        session: {
          id: SESSION_ID,
          turnStart: session.turnStart,
          turnEnd: session.turnEnd,
          toolResults: session.toolResults,
          optimizerMarkers: session.markers,
          baselineMarkers: baseSession.markers,
          lastEventTime: session.lastTime ? new Date(session.lastTime).toISOString() : null,
        },
        stats: stats && {
          loads: stats.loads,
          hookCalls: stats.hookCalls,
          hookCallsDelta: baseline ? stats.hookCalls - baseline.hookCalls : null,
          seen: stats.seen,
          optimized: stats.optimized,
          optimizedDelta: baseline ? stats.optimized - baseline.optimized : null,
          deduped: stats.deduped,
          batchToolCalls: stats.batchToolCalls,
          bytesBefore: stats.bytesBefore,
          bytesAfter: stats.bytesAfter,
          compressionRatioPct: stats.bytesBefore ? +((1 - stats.bytesAfter / stats.bytesBefore) * 100).toFixed(1) : 0,
          tokensSavedEst: stats.tokensSavedEst,
          tokensSavedDelta: baseline ? stats.tokensSavedEst - baseline.tokensSavedEst : null,
          byTool: stats.byTool,
        },
      }
      fs.mkdirSync('F:/workspace/token-audit/data', { recursive: true })
      fs.writeFileSync(OUT, JSON.stringify(report, null, 2))
      console.log('DONE reason=' + report.reason)
      console.log('FINAL ' + JSON.stringify(report.stats && {
        hookCalls: report.stats.hookCalls, optimized: report.stats.optimized,
        saved: report.stats.tokensSavedEst, savedDelta: report.stats.tokensSavedDelta,
        markers: report.session.optimizerMarkers,
      }))
      process.exit(0)
    }
  }
}, INTERVAL_MS)
