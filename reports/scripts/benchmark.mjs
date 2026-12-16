import { optimizeBody, estimateTokens, utf8Bytes } from '../local-plugins/dsh-tool-optimizer/lib/optimize.js'
import fs from 'node:fs'

const cfg = {
  budgetChars: 12000, headLines: 110, tailLines: 50, maxErrorLines: 40, maxLineChars: 400,
  denoise: true, jsonCompact: true, jsonTable: true
}

function sampleLog() {
  const lines = []
  for (let i = 0; i < 1200; i++) {
    if (i === 713) lines.push('FAIL src/parser.ts:42:7 - expected token "}" but got EOF')
    else if (i === 901) lines.push('Error: connect ECONNREFUSED 127.0.0.1:11434')
    else if (i === 1001) lines.push('    at Object.<anonymous> (F:\\deepseek\\build\\bundle.js:' + i + ':13)')
    else lines.push('\x1b[90m' + String(i).padStart(4, '0') + '\x1b[0m [build] transforming module src/feature-' + (i % 97) + '/index.ts (' + (i * 37 % 900) + ' KB) ok')
  }
  return lines.join('\n')
}
function sampleJson() {
  const rows = []
  for (let i = 0; i < 300; i++) rows.push({ id: 'sku-' + i, name: 'Product ' + i, price: 10 + i * 0.5, inStock: i % 3 !== 0, category: 'cat-' + (i % 8) })
  return JSON.stringify(rows, null, 2)
}
function sampleTable() {
  const lines = ['pid   cpu%  mem(MB)  command']
  for (let i = 0; i < 700; i++) lines.push(String(1000 + i).padEnd(6) + (i % 37 + 0.5).toFixed(1).padStart(6) + (120 + i % 80).toString().padStart(9) + '  node worker-' + (i % 12) + '.js --shard=' + (i % 7))
  return lines.join('\n')
}
function sampleNoise() {
  const out = []
  for (let i = 0; i < 400; i++) {
    out.push('\x1b[32m✓\x1b[0m test ' + i + ' passed (1.' + i % 9 + 'ms)')
    if (i % 4 === 0) out.push('\n\n\n\n')
  }
  return out.join('\n')
}

const cases = {
  'ansi-build-log-1200-lines': sampleLog(),
  'json-300-objects-pretty': sampleJson(),
  'process-table-700-rows': sampleTable(),
  'ansi-test-output-400-lines': sampleNoise()
}
const results = {}
for (const [name, text] of Object.entries(cases)) {
  const cand = optimizeBody(text, cfg)
  const before = estimateTokens(text), after = cand ? estimateTokens(cand.body) : before
  results[name] = {
    beforeBytes: utf8Bytes(text), afterBodyBytes: cand ? utf8Bytes(cand.body) : utf8Bytes(text),
    bytesSavedPct: cand ? Math.round((1 - cand.body.length / text.length) * 1000) / 10 : 0,
    estTokensBefore: before, estTokensAfterBody: after,
    estTokensSavedPct: cand ? Math.round((1 - after / before) * 1000) / 10 : 0,
    kind: cand ? cand.kind : 'none', lossless: cand ? cand.lossless : null
  }
}
console.log(JSON.stringify(results, null, 2))
fs.writeFileSync(new URL('./benchmark-results.json', import.meta.url), JSON.stringify(results, null, 2))
