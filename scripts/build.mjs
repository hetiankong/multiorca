import { join } from 'node:path'
import { cpSync, existsSync, mkdirSync, rmSync, readdirSync } from 'node:fs'
import { env, desktop, orca, run, root, path, json, lock, capture, requireMac } from './lib.mjs'

requireMac()
const environment = env('orca')
const multicaEnvironment = env('multica')
function host(...args) {
  run('pnpm', args, orca, environment)
}
function multica(...args) {
  run('pnpm', args, desktop, multicaEnvironment)
}
const bundle = process.argv.includes('--package')
const version = json(path('package.json')).version
const localVersion = lock.orca.tag.slice(1) + '-multiorca.' + version
if (!process.argv.includes('--reuse')) {
  await import('./integrate.mjs')
  await import('./brand.mjs')
  const pm = join(capture('xcode-select', ['-p']).trim(), 'usr/lib/swift/pm/ManifestAPI')
  if (existsSync(pm) && !process.env.SWIFTPM_CUSTOM_LIBS_DIR) {
    // CLT upgrades can leave an older private interface beside the shipped public SwiftPM module.
    const dest = path('.cache/swiftpm/ManifestAPI')
    mkdirSync(dest, { recursive: true })
    cpSync(pm, dest, { recursive: true })
    for (const file of readdirSync(dest, { recursive: true })) {
      if (file.endsWith('.private.swiftinterface')) rmSync(join(dest, file))
    }
    environment.SWIFTPM_CUSTOM_LIBS_DIR = path('.cache/swiftpm')
  }
  multica('run', 'bundle-voice-engine', '--required')
  multica('exec', 'electron-vite', 'build')
  await import('./stage.mjs')
  host('run', 'ensure:electron-runtime')
  host('run', 'build:wsl-guest')
  host('run', 'build:native')
  // Do not run the upstream dev CLI installer: it links into a system-wide bin directory.
  run('node', ['config/scripts/cli-build/build-cli.mjs'], orca, environment)
  run(
    'node',
    ['config/scripts/cli-build/verify-cli-bin.mjs', '--fix-executable', '--fix-package-json'],
    orca,
    environment
  )
  for (const task of [
    'build:electron-vite',
    'verify:built-skills-cli',
    'build:web-from-renderer',
    'build:mobile-web'
  ])
    host('run', task)
}
if (bundle) {
  Object.assign(environment, {
    ORCA_LOCAL_BUILD_VERSION: localVersion,
    CSC_IDENTITY_AUTO_DISCOVERY: 'false'
  })
  host(
    'exec',
    'electron-builder',
    '--config',
    'config/electron-builder.config.cjs',
    '--mac',
    '--arm64',
    '--dir',
    '--publish',
    'never'
  )
  const app = join(orca, 'dist/mac-arm64/MultiOrca.app')
  const contents = join(app, 'Contents')
  const tools = join(contents, 'Resources/multiorca/desktop/resources')
  run('codesign', ['--force', '--sign', '-', join(tools, 'bin/multica')])
  for (const file of readdirSync(join(tools, 'voice-engine')))
    if (/\.(dylib|node)$/.test(file))
      run('codesign', ['--force', '--sign', '-', join(tools, 'voice-engine', file)])
  const frameworks = join(contents, 'Frameworks')
  for (const file of readdirSync(frameworks))
    if (/\.(framework|app)$/.test(file))
      run('codesign', ['--force', '--sign', '-', join(frameworks, file)])
  run('codesign', ['--force', '--sign', '-', app])
  run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app])
  const out = path('dist')
  mkdirSync(out, { recursive: true })
  const artifact = join(out, 'MultiOrca-' + version + '-arm64.zip')
  run('ditto', ['-c', '-k', '--keepParent', '--sequesterRsrc', app, artifact], root)
  console.log('Local build:', artifact)
}
