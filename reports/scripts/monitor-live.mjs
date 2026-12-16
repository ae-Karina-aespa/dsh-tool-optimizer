import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import zlib from 'node:zlib'

const args = process.argv.slice(2)
function argNum(name, def) {
  const i = args.indexOf('--' + name)
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : def
}
const IDLE_SEC = argNum('idle', 30)
const MAX_SEC = argNum('max', 900)
const START = Date.now()
const SESSIONS_ROOT = path.join(os.homedir(), '.dsh', 'sessions')
const OPT_DIR = path.join(os.homedir(), '.dsh', 'tool-optimizer')
const STATS = path.join(OPT_DIR, 'stats.json')
const CALLS = path.join(OPT_DIR, 'calls.jsonl')

function stamp() { return new Date().toTimeString().slice(0, 8) }
function log(s) { console.log('[' + stamp() + '] ' + s) }

function findSessionFiles() {
  const out = []
  try {
    for (const d of fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true })) {
      if (!d.isDirectory()) continue
      const base = path.join(SESSIONS_ROOT, d.name)
      for (const s of fs.readdirSync(base, { withFileTypes: true })) {
        if (!s.isDirectory()) continue
        const f = path.join(base, s.name, 'session.v4.jsonl.zstd')
        try {
          const st = fs.statSync(f)
          if (st.mtimeMs >= START - 30 * 60 * 1000) out.push({ id: s.name, file: f, stat: st })
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  return out
}

const fileState = new Map()
for (const item of findSessionFiles()) {
  fileState.set(item.file, { offset: item.stat.size, carry: '', id: item.id })
  log('watching session ' + item.id.slice(0, 20) + ' (baseline size ' + item.stat.size + ')')
}

function scanFile(entry) {
  const events = []
  let st
  try { st = fs.statSync(entry.path) } catch { return events }
  let state = fileState.get(entry.path)
  if (!state) { state = { offset: st.size, carry: '', id: entry.id }; fileState.set(entry.path, state); return events }
  if (st.size < state.offset) { state.offset = 0; state.carry = '' }
  if (st.size === state.offset) return events
  let base = state.offset
  const readFrom = (pos, len) => {
    const fd = fs.openSync(entry.path, 'r')
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, pos)
    fs.closeSync(fd)
    return buf
  }
  let buf = readFrom(base, st.size - base)
  const isMagic = (b, i) => i + 3 < b.length && b[i] === 0x28 && b[i + 1] === 0xB5 && b[i + 2] === 0x2F && b[i + 3] === 0xFD
  if (buf.length >= 4 && !isMagic(buf, 0)) {
    base = 0
    buf = readFrom(0, st.size)
  }
  const offs = []
  for (let i = 0; i < buf.length - 3; i++) if (isMagic(buf, i)) offs.push(i)
  offs.push(buf.length)
  let consumedTo = 0
  let text = state.carry
  for (let k = 0; k < offs.length - 1; k++) {
    const seg = buf.subarray(offs[k], offs[k + 1])
    try {
      text += zlib.zstdDecompressSync(seg).toString('utf8')
      consumedTo = offs[k + 1]
    } catch { break }
  }
  if (consumedTo === 0) return events
  state.offset = base + consumedTo
  const lines = text.split('\n')
  state.carry = lines.pop() || ''
  for (const line of lines) {
    if (!line.trim()) continue
    let o; try { o = JSON.parse(line) } catch { continue }
    events.push(o)
  }
  return events
}

function getBili() {
  return new Promise(resolve => {
    const req = http.get('http://127.0.0.1:18787/__bili/overview', { timeout: 3000 }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', c => { body += c })
      res.on('end', () => { try { resolve(JSON.parse(body).overview) } catch { resolve(null) } })
    })
    req.on('timeout', () => { req.destroy(); resolve(null) })
    req.on('error', () => resolve(null))
  })
}

let lastStatsSig = ''
let callsOffset = 0
try { callsOffset = fs.statSync(CALLS).size } catch { /* none */ }
let baseline = { bili: null }
baseline.bili = await getBili()
if (baseline.bili) log('bili baseline requests=' + baseline.bili.requests + ' cost=$' + Number(baseline.bili.costUsdTotal).toFixed(4) + ' netSaved=' + Math.round(baseline.bili.netSavedTotal))
try {
  const s = fs.readFileSync(STATS, 'utf8')
  lastStatsSig = s
  log('stats baseline: ' + s.replace(/\s+/g, ' ').slice(0, 260))
} catch { log('stats not created yet (no output > trigger threshold and no batch call so far)') }

function parseAllEvents(file) {
  const out = []
  try {
    const buf = fs.readFileSync(file)
    const offs = []
    for (let i = 0; i < buf.length - 3; i++) if (buf[i] === 0x28 && buf[i + 1] === 0xB5 && buf[i + 2] === 0x2F && buf[i + 3] === 0xFD) offs.push(i)
    offs.push(buf.length)
    for (let k = 0; k < offs.length - 1; k++) {
      try {
        const text = zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1])).toString('utf8')
        for (const line of text.split('\n')) {
          if (!line.trim()) continue
          try { const o = JSON.parse(line); if (o && o.type) out.push(o) } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return out
}

const pending = new Map()
for (const f of findSessionFiles()) {
  if (f.stat.mtimeMs < START - 10 * 60 * 1000) continue
  const evs = parseAllEvents(f.file)
  const localCalls = new Map()
  for (const e of evs) {
    if (e.type === 'tool/call') { localCalls.set(e.data && e.data.callId, e.data && e.data.name); pending.set(e.data && e.data.callId, e.data && e.data.name) }
    else if (e.type === 'tool/result') {
      const m = e.data && e.data.message || {}
      const cid = m.toolCallId || (m.source && m.source.callId)
      pending.delete(cid)
    }
  }
}
if (pending.size > 0) log('currently pending tool call(s): ' + Array.from(pending.values()).join(', ') + ' (will NOT stop while pending)')

let lastActivity = START
let prevBiliReq = baseline.bili ? baseline.bili.requests : 0
let prevBiliCost = baseline.bili ? baseline.bili.costUsdTotal : 0
const totals = { events: 0, calls: 0, results: 0, optimized: 0, deduped: 0, batchCalls: 0, maxResultLen: 0, newCalls: [], startBiliReq: prevBiliReq, startBiliCost: prevBiliCost }
const callNames = new Map()
let tick = 0
let lastHeartbeat = START

while (true) {
  tick++
  const now = Date.now()
  // sessions
  for (const f of findSessionFiles()) {
    if (!fileState.has(f.file)) {
      fileState.set(f.file, { offset: f.stat.size, carry: '', id: f.id })
      log('new session file: ' + f.id.slice(0, 20))
      continue
    }
    const entry = { path: f.file, id: f.id }
    const events = scanFile(entry)
    for (const e of events) {
      if (!e || !e.type) continue
      lastActivity = now
      totals.events++
      if (e.type === 'tool/call') {
        totals.calls++
        const name = e.data && e.data.name || '?'
        const cid = e.data && e.data.callId
        callNames.set(cid, name)
        pending.set(cid, name)
        if (name === 'batch_tools') totals.batchCalls++
        totals.newCalls.push(name)
        log('TOOL CALL #' + totals.calls + ' ' + name + ' args=' + String(e.data && e.data.arguments || '').length + 'B')
      } else if (e.type === 'tool/result') {
        const m = e.data && e.data.message || {}
        const text = Array.isArray(m.content) ? m.content.filter(b => b.type === 'text').map(b => b.text).join('') : ''
        const opt = text.includes('[tool-optimizer #')
        const dedup = text.includes('重复输出已折叠')
        if (opt) totals.optimized++
        if (dedup) totals.deduped++
        if (text.length > totals.maxResultLen) totals.maxResultLen = text.length
        totals.results++
        const rcid = m.toolCallId || (m.source && m.source.callId)
        pending.delete(rcid)
        const cname = callNames.get(rcid) || '?'
        log('  result ' + cname + ': ' + text.length + ' chars' + (dedup ? ' [DEDUPED]' : opt ? ' [OPTIMIZED]' : '') + (m.isError ? ' [ERROR]' : '') + (pending.size ? ' | pending=' + pending.size : ''))
      } else if (e.type === 'assistant/message' || e.type === 'turn/end' || e.type === 'step/start' || e.type === 'user/message') {
        if (e.type === 'turn/end') log('turn/end')
      }
    }
  }
  // stats
  try {
    const s = fs.readFileSync(STATS, 'utf8')
    if (s !== lastStatsSig) {
      lastStatsSig = s
      lastActivity = now
      try {
        const j = JSON.parse(s)
        log('STATS updated: optimized=' + j.optimized + ' deduped=' + j.deduped + ' tokSavedEst=' + j.tokensSavedEst + ' batchCalls=' + j.batchToolCalls + ' batchExec=' + j.batchExecutedCalls + ' byTool=' + JSON.stringify(j.byTool))
      } catch { log('STATS updated (unparsable)') }
    }
  } catch { /* not yet */ }
  // calls log
  try {
    const size = fs.statSync(CALLS).size
    if (size > callsOffset) {
      const fd = fs.openSync(CALLS, 'r')
      const buf = Buffer.alloc(size - callsOffset)
      fs.readSync(fd, buf, 0, buf.length, callsOffset)
      fs.closeSync(fd)
      callsOffset = size
      lastActivity = now
      for (const line of buf.toString('utf8').split('\n')) if (line.trim()) log('CALL-LOG ' + line)
    }
  } catch { /* none */ }
  // bili
  if (tick % 2 === 0) {
    const o = await getBili()
    if (o && o.requests !== prevBiliReq) {
      lastActivity = now
      log('bili requests ' + prevBiliReq + ' -> ' + o.requests + ' | cost $' + Number(prevBiliCost).toFixed(4) + ' -> $' + Number(o.costUsdTotal).toFixed(4) + ' | inputTokens ' + o.inputTokens + ' | netSaved ' + Math.round(o.netSavedTotal))
      prevBiliReq = o.requests
      prevBiliCost = o.costUsdTotal
    }
  }
  const elapsed = now - START
  if (elapsed > 10000 && now - lastActivity > IDLE_SEC * 1000 && pending.size === 0) {
    log('no new session/tool/stats/bili activity for ' + IDLE_SEC + 's and no pending tool -> task finished')
    break
  }
  if (elapsed > MAX_SEC * 1000) { log('max monitor duration reached; pending=' + pending.size); break }
  if (now - lastHeartbeat > 30000) {
    lastHeartbeat = now
    log('heartbeat: calls=' + totals.calls + ' results=' + totals.results + ' optimized=' + totals.optimized + ' batch=' + totals.batchCalls + ' pending=' + pending.size + (pending.size ? ' (' + Array.from(pending.values()).join(',') + ')' : '') + ' stats=' + (lastStatsSig ? 'present' : 'absent'))
  }
  await new Promise(r => setTimeout(r, 2000))
}

const endBili = await getBili()
if (endBili) {
  log('FINAL bili: requests +' + (endBili.requests - totals.startBiliReq) + ' (' + endBili.requests + ') | cost delta $' + (endBili.costUsdTotal - totals.startBiliCost).toFixed(4) + ' (total $' + Number(endBili.costUsdTotal).toFixed(4) + ') | netSavedTotal ' + Math.round(endBili.netSavedTotal))
}
log('FINAL monitor: calls=' + totals.calls + ' results=' + totals.results + ' optimized=' + totals.optimized + ' deduped=' + totals.deduped + ' batchCalls=' + totals.batchCalls + ' maxResultLen=' + totals.maxResultLen + ' tools=' + JSON.stringify(totals.newCalls))
console.log('MONITOR_DONE')
