import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const outFile = process.argv[2] || 'usage-snapshot.json'
function get(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 4000 }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', c => { body += c })
      res.on('end', () => { try { resolve(JSON.parse(body)) } catch (e) { reject(e) } })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
  })
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }

const snapshot = {
  takenAt: new Date().toISOString(),
  bili: null,
  pluginStats: readJson(path.join(os.homedir(), '.dsh', 'tool-optimizer', 'stats.json')),
  whale: null
}
try {
  const ov = await get('http://127.0.0.1:18787/__bili/overview')
  const o = ov.overview || {}
  snapshot.bili = {
    sessions: o.sessions, requests: o.requests, inputTokens: o.inputTokens, cachedTokens: o.cachedTokens,
    outputTokens: o.outputTokens, grossSavedTotal: o.grossSavedTotal, netSavedTotal: o.netSavedTotal,
    repayTotal: o.repayTotal, costUsdTotal: o.costUsdTotal, savedUsdTotal: o.savedUsdTotal, hitPct: o.hitPct
  }
} catch (e) {
  snapshot.biliError = e.message
}
const usage = readJson(path.join(os.homedir(), '.dsh', '.dshw-usage.json'))
if (usage) {
  snapshot.whale = { date: usage.date, todayUsage: usage.todayUsage, lastBalance: usage.lastBalance, historyLen: Object.keys(usage.history || {}).length }
}
fs.writeFileSync(outFile, JSON.stringify(snapshot, null, 2))
console.log('snapshot saved to', outFile)
console.log(JSON.stringify(snapshot, null, 2))
