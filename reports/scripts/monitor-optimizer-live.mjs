// Continuously sample dsh-tool-optimizer runtime stats into a JSONL trace.
// Read-only; never modifies DSH state. Auto-stops after MAX_SAMPLES.
import fs from 'node:fs'

const STATS = 'C:/Users/<user>/.dsh/tool-optimizer/stats.json'
const OUT = 'F:/workspace/token-audit/data/optimizer-live-trace.jsonl'
const INTERVAL_MS = 10000 // 10s
const MAX_SAMPLES = 60 // ~10 minutes

let n = 0
function sample() {
  try {
    const s = JSON.parse(fs.readFileSync(STATS, 'utf8'))
    const row = {
      t: new Date().toISOString(),
      loads: s.loads,
      hookCalls: s.hookCalls,
      seen: s.seen,
      optimized: s.optimized,
      deduped: s.deduped,
      batchToolCalls: s.batchToolCalls,
      belowMinChars: s.belowMinChars,
      skippedTool: s.skippedTool,
      skippedSubcall: s.skippedSubcall,
      bytesBefore: s.bytesBefore,
      bytesAfter: s.bytesAfter,
      tokensSavedEst: s.tokensSavedEst,
      lastHookAt: s.lastHookAt,
      lastActionAt: s.lastActionAt,
    }
    fs.appendFileSync(OUT, JSON.stringify(row) + '\n', 'utf8')
    console.log(JSON.stringify(row))
  } catch (e) {
    console.log(JSON.stringify({ t: new Date().toISOString(), error: e.message }))
  }
  n++
  if (n >= MAX_SAMPLES) {
    clearInterval(timer)
    console.log('DONE ' + n + ' samples')
    process.exit(0)
  }
}
const timer = setInterval(sample, INTERVAL_MS)
sample()
