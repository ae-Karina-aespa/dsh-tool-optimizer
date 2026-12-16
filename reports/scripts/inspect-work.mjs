/**
 * Dump per-turn real work evidence from DSH zstd session logs:
 * - tool calls with arguments (truncated)
 * - final assistant text
 * - workspace changes / deliverables payloads
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'

const ROOT = path.join(os.homedir(), '.dsh', 'sessions')
const ONLY_TURNS = new Set(process.argv.slice(2).filter(x => /^\d+$/.test(x)))
const since = Date.parse('2026-12-16T00:00:00+08:00')

function* frames(buf) {
  const offs = []
  for (let i = 0; i < buf.length - 4; i++) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) offs.push(i)
  }
  offs.push(buf.length)
  for (let k = 0; k < offs.length - 1; k++) {
    try { yield zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1])).toString('utf8') } catch {}
  }
}
function textOf(c) {
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return c.filter(b => b && (b.type === 'text' || typeof b.text === 'string')).map(b => String(b.text || '')).join('')
}
const turns = new Map()
for (const d of fs.readdirSync(ROOT, { withFileTypes: true })) {
  if (!d.isDirectory()) continue
  const base = path.join(ROOT, d.name)
  for (const s of fs.readdirSync(base, { withFileTypes: true })) {
    if (!s.isDirectory()) continue
    const f = path.join(base, s.name, 'session.v4.jsonl.zstd')
    if (!fs.existsSync(f)) continue
    let carry = ''
    for (const chunk of frames(fs.readFileSync(f))) {
      const lines = (carry + chunk).split('\n')
      carry = lines.pop() || ''
      for (const line of lines) {
        if (!line.trim()) continue
        let o
        try { o = JSON.parse(line) } catch { continue }
        if (!o || !o.type || (Number(o.time) || 0) < since) continue
        const id = o.data && o.data.turn
        if (id === undefined || id === null) continue
        const key = String(id)
        if (ONLY_TURNS.size && !ONLY_TURNS.has(key)) continue
        if (!turns.has(key)) turns.set(key, { id: key, events: [] })
        turns.get(key).events.push({ t: Number(o.time) || 0, type: o.type, data: o.data || {} })
      }
    }
  }
}
for (const rec of [...turns.values()].sort((a, b) => Number(a.id) - Number(b.id))) {
  const ev = rec.events.sort((a, b) => a.t - b.t)
  console.log('\n===== TURN', rec.id, 'events', ev.length, '=====')
  // user / final assistant
  for (const e of ev.filter(x => x.type === 'user/message')) {
    console.log('USER:', textOf(e.data.content).replace(/\s+/g, ' ').slice(0, 1200))
  }
  const assistants = ev.filter(x => x.type === 'assistant/message')
  for (const e of assistants.slice(-2)) {
    console.log('ASSISTANT@' + new Date(e.t).toISOString().slice(11, 19) + ':', textOf((e.data.message || {}).content).slice(-3500))
  }
  console.log('--- tool calls ---')
  for (const e of ev.filter(x => x.type === 'tool/call')) {
    const a = e.data.arguments
    let s = typeof a === 'string' ? a : JSON.stringify(a || {})
    s = s.replace(/\s+/g, ' ').slice(0, 500)
    console.log(new Date(e.t).toISOString().slice(11, 19), e.data.name, s)
  }
  console.log('--- changes / deliverables ---')
  for (const e of ev.filter(x => ['workspace/changes', 'deliverables/presented', 'job/registered'].includes(x.type))) {
    console.log(e.type, JSON.stringify(e.data).slice(0, 2000))
  }
}
