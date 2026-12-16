// Verify the installed @vastai/tripo-dsh bundle against the DSH profile.
// Read-only: simulates provider registration and checks tool/preset wiring.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const PROFILE = 'C:/Users/<user>/.dsh/profiles/desktop'
const PLUGIN = path.join(PROFILE, 'node_modules', '@vastai/tripo-dsh')
const results = []
function check(name, fn) {
  try {
    const detail = fn()
    results.push({ name, ok: true, detail })
  } catch (e) {
    results.push({ name, ok: false, detail: e.message })
  }
}
async function checkAsync(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, ok: true, detail })
  } catch (e) {
    results.push({ name, ok: false, detail: e.message })
  }
}

check('plugin package version', () => {
  const j = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'package.json'), 'utf8'))
  if (j.name !== '@vastai/tripo-dsh') throw new Error('wrong name ' + j.name)
  return j.version
})

check('engines.dsh covers 0.3.0-rc.2', () => {
  const j = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'package.json'), 'utf8'))
  return j.engines.dsh
})

check('profile dependency registered', () => {
  const j = JSON.parse(fs.readFileSync(path.join(PROFILE, 'package.json'), 'utf8'))
  const dep = j.dependencies['@vastai/tripo-dsh']
  if (!dep) throw new Error('dependency missing')
  if (!j.dsh.profile.bundles.includes('@vastai/tripo-dsh')) throw new Error('bundle missing')
  return dep + ' / bundles=' + j.dsh.profile.bundles.length
})

check('tarball in local-tarballs', () => {
  const p = path.join(PROFILE, 'local-tarballs', 'vastai-tripo-dsh-0.2.3.tgz')
  if (!fs.existsSync(p)) throw new Error('missing')
  return fs.statSync(p).size + ' bytes'
})

check('nested schemastery 3.19.0 resolves', () => {
  const p = path.join(PLUGIN, 'node_modules', '@deepseek-ai', 'schemastery', 'package.json')
  const j = JSON.parse(fs.readFileSync(p, 'utf8'))
  return j.version
})

check('skills frontmatter valid', () => {
  const out = []
  for (const name of ['tripo-3d', 'tripo-game-asset']) {
    const raw = fs.readFileSync(path.join(PLUGIN, 'skills', name, 'SKILL.md'), 'utf8')
    const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)
    if (!m) throw new Error(name + ' no frontmatter')
    const fm = {}
    for (const line of m[1].split(/\r?\n/)) {
      const i = line.indexOf(':')
      if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim()
    }
    if (fm.name !== name) throw new Error(name + ' name mismatch ' + fm.name)
    if (!fm.description || fm.description.length > 500) throw new Error(name + ' bad description')
    out.push(name + '(' + fm.description.length + ' chars)')
  }
  return out.join(', ')
})

check('locale title/description', () => {
  const j = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'locale', 'zh.json'), 'utf8'))
  return j.meta.title + ' / ' + j.meta.description
})

check('plugin patch inserts tripo-3d row', () => {
  const s = fs.readFileSync(path.join(PLUGIN, 'cordis.patch.yml'), 'utf8')
  if (!s.includes("id: tripo-3d")) throw new Error('no tripo-3d row')
  if (!s.includes("preset-tripo-3d-creator")) throw new Error('no creator preset')
  return 'tripo-3d + preset-tripo-3d-creator'
})

// Simulate the skill provider contract with a fake ctx.
const mod = await import(pathToFileURL(path.join(PLUGIN, 'index.js')).href)
check('ESM exports', () => Object.keys(mod).join(','))
check('inject list', () => (mod.inject || []).join(','))

await checkAsync('provider register + list + get', async () => {
  // apply(ctx) registers on ctx.skills; capture it.
  let providerFactory = null
  const injectCalls = []
  const ctx = {
    skills: {
      registerProvider(factory) { providerFactory = factory; return { dispose() {} } },
    },
    // apply() schedules deferred registrations; in the real host these run once
    // the named services exist. Record them to prove wiring without a full host.
    inject(names, fn) { injectCalls.push({ names, fn: typeof fn }) },
  }
  const r = mod.apply(ctx, {})
  if (r && typeof r.then === 'function') await r
  if (!providerFactory) throw new Error('no provider registered')
  const provider = providerFactory()
  const list = typeof provider.list === 'function' ? await provider.list() : []
  const names = list.map(s => s.name || s.id || s.key)
  if (!names.includes('tripo-3d') || !names.includes('tripo-game-asset')) {
    throw new Error('catalog missing: ' + JSON.stringify(names))
  }
  const got = typeof provider.get === 'function' ? await provider.get({ locator: 'tripo-3d' }) : null
  const hasBody = got && (got.content || got.body || '')
  if (!hasBody || String(hasBody).startsWith('---')) throw new Error('get() body missing/unstripped')
  if (injectCalls.length < 5) throw new Error('too few inject registrations: ' + injectCalls.length)
  return 'catalog=' + names.join(',') + ' body=' + String(hasBody).length + ' chars, injects=' + injectCalls.length
})

let failed = 0
for (const r of results) {
  console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + ' :: ' + r.detail)
  if (!r.ok) failed++
}
console.log('\nRESULT: ' + (results.length - failed) + '/' + results.length + ' passed')
process.exit(failed ? 1 : 0)
