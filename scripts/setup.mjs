import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import {
  archiveUrl,
  cliUrl,
  env,
  fetchFile,
  lock,
  path,
  requireMac,
  run,
  orca,
  multi,
  root
} from './lib.mjs'

requireMac()
const nodeFile = path('.cache/node.tgz')
await fetchFile(
  'https://nodejs.org/dist/v24.24.0/node-v24.24.0-darwin-arm64.tar.gz',
  nodeFile,
  'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14'
)
mkdirSync(path('.tools/node'), { recursive: true })
run('tar', ['-xzf', nodeFile, '--strip-components=1', '-C', path('.tools/node')])
for (const [pkg, version] of [
  ['pnpm', lock.orca.pnpm],
  ['pnpm', lock.multica.pnpm],
  ['@oven/bun-darwin-aarch64', lock.orca.bun]
]) {
  run(
    'npm',
    [
      'install',
      '--prefix',
      path('.tools', version),
      '--no-save',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      pkg + '@' + version
    ],
    root,
    env('orca')
  )
}
for (const [name, pin] of Object.entries(lock)) {
  const tar = path('.cache', name + '.tgz')
  await fetchFile(archiveUrl(pin), tar, pin.sha256)
  const dir = path('.build', name)
  const stamp = path(dir, '.revision')
  if (existsSync(stamp) && readFileSync(stamp, 'utf8') !== pin.commit) {
    throw new Error('Move ' + dir + ' aside before changing the upstream version.')
  }
  mkdirSync(dir, { recursive: true })
  run('tar', ['-xzf', tar, '--strip-components=1', '-C', dir])
  writeFileSync(stamp, pin.commit)
}
await fetchFile(cliUrl(lock.multica), path('.cache/multica-cli.tar.gz'), lock.multica.cliSha256)
run('pnpm', ['install', '--frozen-lockfile'], orca, env('orca'))
run('pnpm', ['-C', 'mobile', 'install', '--frozen-lockfile'], orca, env('orca'))
run(
  'pnpm',
  ['--filter', '@multica/desktop...', 'install', '--frozen-lockfile', '--ignore-scripts'],
  multi,
  env('multica')
)
await import('./rust.mjs')
