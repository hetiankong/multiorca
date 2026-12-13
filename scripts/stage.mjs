import { cpSync, mkdirSync, copyFileSync, readFileSync, rmSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { builtinModules } from 'node:module'
import { path, orca, desktop, multi, lock, run, sha256 } from './lib.mjs'

const out = join(orca, 'multiorca')
const m = join(out, 'desktop')
const bin = join(m, 'resources/bin')
const licenses = join(out, 'licenses')
const cli = path('.cache/multica-cli.tar.gz')
if ((await sha256(cli)) !== lock.multica.cliSha256)
  throw new Error('Unexpected Multica CLI checksum')
const main = readFileSync(join(desktop, 'out/main/index.js'), 'utf8')
for (const [, dep] of main.matchAll(/require\(["']([^"']+)["']\)/g)) {
  if (dep !== 'electron' && !builtinModules.includes(dep.replace(/^node:/, '')))
    throw new Error('Multica build has unbundled dependency ' + dep)
}
if (!main.includes('exports.start =') || main.includes('requestSingleInstanceLock('))
  throw new Error('Expected embedded entry point')
mkdirSync(bin, { recursive: true })
mkdirSync(licenses, { recursive: true })
cpSync(path('integration/host'), out, { recursive: true })
copyFileSync(path('versions.json'), join(out, 'versions.json'))
rmSync(join(m, 'out'), { force: true, recursive: true })
cpSync(join(desktop, 'out'), join(m, 'out'), { recursive: true })
cpSync(join(desktop, 'resources/tray'), join(m, 'resources/tray'), { recursive: true })
cpSync(join(desktop, 'resources/voice-engine'), join(m, 'resources/voice-engine'), {
  recursive: true
})
copyFileSync(join(desktop, 'resources/icon.png'), join(m, 'resources/icon.png'))
run('tar', ['-xzf', cli, '-C', bin, 'multica', 'LICENSE', 'NOTICE'])
chmodSync(join(bin, 'multica'), 0o755)
for (const [src, name] of [
  [path('LICENSE'), 'MultiOrca'],
  [join(orca, 'LICENSE'), 'Orca'],
  [join(multi, 'LICENSE'), 'Multica'],
  [join(multi, 'NOTICE'), 'Multica-NOTICE'],
  [join(multi, 'packages/ee/LICENSE'), 'Multica-EE'],
  [join(multi, 'server/ee/LICENSE'), 'Multica-server-EE']
])
  copyFileSync(src, join(licenses, name + '.txt'))
