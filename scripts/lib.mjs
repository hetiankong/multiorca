import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'

export const root = fileURLToPath(new URL('../', import.meta.url))
export const path = (...parts) => resolve(root, ...parts)
export const json = (file) => JSON.parse(readFileSync(file, 'utf8'))
export const lock = json(path('versions.json'))
export const orca = path('.build/orca')
export const multi = path('.build/multica')
export const desktop = join(multi, 'apps/desktop')
export const cliName = (v) => 'multica-cli-' + v.tag.slice(1) + '-darwin-arm64.tar.gz'
export const cliUrl = (v) =>
  'https://github.com/' + v.repo + '/releases/download/' + v.tag + '/' + cliName(v)
export const archiveUrl = (v) => 'https://codeload.github.com/' + v.repo + '/tar.gz/' + v.commit
export function run(command, args, cwd = root, env = {}) {
  console.log('>', command, ...args)
  const r = spawnSync(command, args, { cwd, stdio: 'inherit', env: { ...process.env, ...env } })
  if (r.error) throw r.error
  if (r.status !== 0) throw new Error(command + ' failed: ' + (r.signal || r.status))
}
export function capture(command, args, cwd = root) {
  return execFileSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 12 * 1024 * 1024 })
}
export function env(which) {
  const bin = path('.tools', lock[which].pnpm, 'node_modules/.bin')
  const native = path('.tools', lock[which].pnpm, 'node_modules/@pnpm/exe.darwin-arm64')
  const bun = path('.tools', lock.orca.bun, 'node_modules/@oven/bun-darwin-aarch64/bin')
  return {
    PATH: [
      path('.tools/node/bin'),
      path('.tools/rust/bin'),
      native,
      bin,
      bun,
      process.env.PATH
    ].join(':'),
    CARGO_HOME: path('.cache/cargo'),
    HUSKY: '0',
    ORCA_BACKGROUND_LAUNCH: '1',
    ORCA_BUILD_COMMIT: lock.orca.commit,
    ORCA_COMPUTER_MACOS_BUNDLE_ID: 'io.github.multiorca.computer-use',
    npm_config_registry: 'https://registry.npmjs.org'
  }
}
export function requireMac() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64')
    throw new Error('MultiOrca currently builds on Apple Silicon macOS.')
}
export async function sha256(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
export async function fetchFile(url, file, expected) {
  mkdirSync(dirname(file), { recursive: true })
  if (existsSync(file) && expected && (await sha256(file)) === expected) return expected
  const part = file + '.partial'
  try {
    run('curl', [
      '--proto',
      '=https',
      '-fsSL',
      '--retry',
      '3',
      '--max-time',
      '900',
      '-o',
      part,
      url
    ])
    const actual = await sha256(part)
    if (expected && actual !== expected)
      throw new Error('SHA-256 mismatch for ' + url + ': ' + actual)
    renameSync(part, file)
    return actual
  } finally {
    rmSync(part, { force: true })
  }
}
