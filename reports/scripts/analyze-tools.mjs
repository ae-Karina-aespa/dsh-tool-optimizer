import fs from 'node:fs'
import zlib from 'node:zlib'
import { estimateTokens } from '../local-plugins/dsh-tool-optimizer/lib/optimize.js'

function readHeader(id) {
  const f = 'C:/Users/<user>/.dsh/sessions/--F-deepseek--/' + id + '/session.v4.jsonl.zstd'
  const buf = fs.readFileSync(f)
  const offs = []
  for (let i = 0; i < buf.length - 4; i++) if (buf[i] === 0x28 && buf[i + 1] === 0xB5 && buf[i + 2] === 0x2F && buf[i + 3] === 0xFD) offs.push(i)
  offs.push(buf.length)
  let carry = ''
  for (let k = 0; k < offs.length - 1; k++) {
    let txt
    try { txt = zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1])).toString('utf8') } catch { continue }
    const lines = (carry + txt).split('\n'); carry = lines.pop() || ''
    for (const l of lines) {
      if (!l.trim()) continue
      let o; try { o = JSON.parse(l) } catch { continue }
      if (o.type === 'request/header') return o.data.header
      if (o.type === 'agent-preset/selected') console.error('preset event', JSON.stringify(o).slice(0, 200))
    }
  }
  return null
}
const ids = ['c50c7d73-8385-4d0d-bd28-2d96b6e12680', 'e2f26876-d588-48ee-9c85-46eafc55d33c', 'session-04567f9e-0ff3-4d2d-9a29-90d9a684dbd5']
for (const id of ids) {
  const h = readHeader(id)
  if (!h) { console.log(id, 'no header'); continue }
  const tools = h.tools || []
  const rows = tools.map(t => ({ name: t.name, tok: estimateTokens(JSON.stringify(t)), bytes: Buffer.byteLength(JSON.stringify(t)) })).sort((a, b) => b.tok - a.tok)
  console.log('\n===', id, 'tools', tools.length, 'total est tok', rows.reduce((a, r) => a + r.tok, 0), 'model', h.config && h.config.model, 'effort', h.config && h.config.reasoningEffort)
  for (const r of rows.slice(0, 20)) console.log(String(r.tok).padStart(6), String(r.bytes).padStart(7), r.name)
  const cats = {}
  for (const r of rows) {
    const n = r.name
    let k = 'other'
    if (n.startsWith('ops_')) k = 'ops_*'
    else if (n.startsWith('web_')) k = 'web_*'
    else if (['read', 'write', 'edit', 'apply_patch', 'grep', 'glob', 'read_image', 'bash', 'pwsh'].includes(n)) k = 'fs/shell'
    else if (n.startsWith('job_')) k = 'job_*'
    else if (n.includes('subagent') || n.includes('agent') || n.includes('team')) k = 'agent_*'
    else if (n.includes('skill')) k = 'skill'
    else if (n.includes('present') || n.includes('todo') || n.includes('ask_user') || n.includes('send_message')) k = 'ui/misc'
    cats[k] = (cats[k] || 0) + r.tok
  }
  console.log('cats', JSON.stringify(cats))
}
