import fs from 'node:fs'
import { createRequire } from 'node:module'
const require = createRequire('file:///C:/Users/<user>/.dsh/profiles/desktop/package.json')
const profile = 'C:/Users/<user>/.dsh/profiles/desktop'
const pkgDir = profile + '/node_modules/dsh-tool-optimizer'
const manifest = JSON.parse(fs.readFileSync(pkgDir + '/package.json', 'utf8'))
const mod = await import('file:///' + pkgDir + '/lib/index.js?t=' + Date.now())
console.log('version:', manifest.version, '| exports:', Object.keys(mod).join(','), '| apply:', typeof mod.apply)
const semver = require('semver')
console.log('engines.dsh satisfies 0.3.0-rc.2:', semver.satisfies('0.3.0-rc.2', manifest.engines.dsh, { includePrerelease: true }))
const yaml = require('js-yaml')
const doc = yaml.load(fs.readFileSync(pkgDir + '/cordis.patch.yml', 'utf8'))
console.log('patch row id:', doc[0].insert[0].id, '| name:', doc[0].insert[0].name, '| shadowMode:', doc[0].insert[0].config.shadowMode, '| budgetChars:', doc[0].insert[0].config.budgetChars)
const prof = JSON.parse(fs.readFileSync(profile + '/package.json', 'utf8'))
console.log('in bundles:', prof.dsh.profile.bundles.includes('dsh-tool-optimizer'), '| dep spec:', prof.dependencies['dsh-tool-optimizer'])
