import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, readFileSync, statSync } from 'node:fs'
import { access, readFile, readdir, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const defaultBundle = '.build/orca/dist/mac-arm64/MultiOrca.app'
const bundleInput = process.env.MULTIORCA_TEST_APP || resolve(root, defaultBundle)
const source = process.env.MULTIORCA_TEST_SOURCE || root
const build = createRequire(new URL('../.build/orca/package.json', import.meta.url))
const codesign = '/usr/bin/codesign'
const appId = 'io.github.multiorca'

function inspectTool(binary, args) {
  try {
    return execFileSync(binary, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 35_000
    }).trim()
  } catch (error) {
    throw new Error(
      `${basename(binary)} failed: ${error.stderr?.toString().trim() || error.message}`
    )
  }
}

function plist(path) {
  return JSON.parse(inspectTool('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path]))
}

function signature(path) {
  inspectTool(codesign, ['--verify', '--strict', '--verbose=2', path])
  const display = spawnSync(codesign, ['-d', '--verbose=4', path], {
    encoding: 'utf8',
    timeout: 20_000
  })
  assert.equal(display.status, 0, display.error?.message ?? 'Unable to read code signature details')
  const details = display.stderr
  const field = (name) =>
    details
      .split('\n')
      .find((line) => line.startsWith(`${name}=`))
      ?.slice(name.length + 1)
  const identifier = field('Identifier')
  const type = field('Signature') ?? field('Authority')
  assert.ok(identifier && type, 'The code signature lacks identity information')
  return { identifier, type, team: field('TeamIdentifier') }
}

function executable(path) {
  assert.ok((statSync(path).mode & 0o111) !== 0, 'Expected an executable file')
}

function arm64(path) {
  assert.equal(inspectTool('/usr/bin/lipo', ['-archs', path]), 'arm64')
}

function requireArchiveFile(asar, archive, name) {
  const stat = asar.statFile(archive, name)
  assert.ok(stat && typeof stat.size === 'number' && stat.size > 0, `Missing archive file ${name}`)
}

export async function inspectBundle(bundle = bundleInput) {
  assert.equal(process.platform, 'darwin', 'The packaged test requires macOS')
  const directory = await realpath(bundle)
  assert.equal(basename(directory), 'MultiOrca.app')
  const contents = join(directory, 'Contents')
  const info = plist(join(contents, 'Info.plist'))
  const lock = JSON.parse(await readFile(join(root, 'versions.json'), 'utf8'))
  const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version
  const packageVersion = `${lock.orca.tag.slice(1)}-multiorca.${version}`
  assert.equal(info.CFBundleIdentifier, appId)
  assert.equal(info.CFBundleDisplayName, 'MultiOrca')
  assert.equal(info.CFBundleName, 'MultiOrca')
  assert.equal(info.CFBundleExecutable, 'MultiOrca')
  assert.equal(info.CFBundleShortVersionString, packageVersion)
  assert.equal(info.CFBundleVersion, packageVersion)
  assert.deepEqual(
    info.CFBundleURLTypes.flatMap(({ CFBundleURLSchemes }) => CFBundleURLSchemes),
    ['multiorca']
  )
  const binary = join(contents, 'MacOS', info.CFBundleExecutable)
  const resources = join(contents, 'Resources')
  const frameworks = join(contents, 'Frameworks')
  executable(binary)
  arm64(binary)
  inspectTool(codesign, ['--verify', '--deep', '--strict', '--verbose=2', directory])
  const outer = signature(directory)
  assert.equal(outer.identifier, appId)
  const helpers = []
  const nestedFrameworks = []
  const helperBinaries = []
  const crashpadLauncher = join(
    frameworks,
    'Electron Framework.framework',
    'Helpers',
    'chrome_crashpad_handler'
  )
  const crashpad = await realpath(crashpadLauncher)
  const frameworkVersions = join(frameworks, 'Electron Framework.framework', 'Versions')
  assert.ok(
    crashpad.startsWith(frameworkVersions + '/') &&
      crashpad.endsWith('/Helpers/chrome_crashpad_handler')
  )
  executable(crashpad)
  arm64(crashpad)
  const crashpadSignature = signature(crashpad)
  assert.equal(crashpadSignature.identifier, 'chrome_crashpad_handler')
  for (const entry of await readdir(frameworks)) {
    const path = join(frameworks, entry)
    if (entry.endsWith('.app')) {
      const nested = plist(join(path, 'Contents', 'Info.plist'))
      const helper = join(path, 'Contents', 'MacOS', nested.CFBundleExecutable)
      assert.ok(nested.CFBundleIdentifier.startsWith(appId + '.helper'))
      assert.ok(nested.CFBundleExecutable.startsWith('MultiOrca Helper'))
      executable(helper)
      arm64(helper)
      helperBinaries.push(helper)
      helpers.push({ name: entry, signature: signature(path) })
    }
    if (entry.endsWith('.framework'))
      nestedFrameworks.push({ name: entry, signature: signature(path) })
  }
  assert.deepEqual(
    helpers.map(({ name }) => name).sort(),
    ['GPU', 'Plugin', 'Renderer']
      .map((name) => `MultiOrca Helper (${name}).app`)
      .concat('MultiOrca Helper.app')
      .sort()
  )
  assert.ok(nestedFrameworks.some(({ name }) => name === 'Electron Framework.framework'))

  const archive = join(resources, 'app.asar')
  const asar = build('@electron/asar')
  const packaged = JSON.parse(asar.extractFile(archive, 'package.json').toString('utf8'))
  assert.equal(packaged.version, packageVersion)
  assert.equal(packaged.main, './out/main/index.js')
  const { algorithm, hash } = info.ElectronAsarIntegrity['Resources/app.asar']
  assert.equal(algorithm, 'SHA256')
  assert.equal(
    createHash('sha256').update(asar.getRawHeader(archive).headerString).digest('hex'),
    hash
  )
  const { FuseV1Options, getCurrentFuseWire } = build('@electron/fuses')
  const fuseWire = await getCurrentFuseWire(directory)
  const fuses = Object.fromEntries(
    [
      'RunAsNode',
      'EnableNodeCliInspectArguments',
      'EnableEmbeddedAsarIntegrityValidation',
      'OnlyLoadAppFromAsar'
    ].map((name) => [name, fuseWire[FuseV1Options[name]] === 49])
  )
  for (const entry of [
    packaged.main.slice(2),
    'out/preload/index.js',
    'out/renderer/index.html',
    'out/cli/index.js'
  ]) {
    requireArchiveFile(asar, archive, entry)
  }

  const resourcesRoot = join(resources, 'multiorca')
  assert.deepEqual(JSON.parse(await readFile(join(resourcesRoot, 'versions.json'), 'utf8')), lock)
  const hostAssets = [
    'host.cjs',
    'workspaces.cjs',
    'connection.cjs',
    'policy.cjs',
    'web.cjs',
    'bar/index.html',
    'bar/preload.cjs',
    'bar/bar.js',
    'bar/workspaces.js',
    'bar/style.css'
  ]
  const sourceAssets = await readdir(join(source, 'integration/host'))
  if (sourceAssets.includes('releases.cjs')) hostAssets.push('releases.cjs')
  for (const name of hostAssets) {
    assert.ok(
      (await readFile(join(resourcesRoot, name))).equals(
        await readFile(join(source, 'integration/host', name))
      ),
      `The package contains a stale host asset: ${name}`
    )
  }
  const nativeHostEntrypoint =
    /process\.resourcesPath[\s\S]{0,170}["'` ]multiorca["'` ]\s*,\s*["'`]host\.cjs["'`]/
  const compiledMainFiles = asar
    .listPackage(archive)
    .filter((name) => /^\/out\/main\/.*\.js$/.test(name))
  assert.ok(
    compiledMainFiles.some((name) =>
      nativeHostEntrypoint.test(asar.extractFile(archive, name.slice(1)).toString('utf8'))
    ),
    'The compiled entry does not resolve the host from packaged Resources'
  )
  const desktopRoot = join(resourcesRoot, 'desktop')
  const desktopMain = await readFile(join(desktopRoot, 'out/main/index.js'), 'utf8')
  assert.match(desktopMain, /exports\.start\s*=/)
  assert.doesNotMatch(desktopMain, /requestSingleInstanceLock\(/)
  const desktopResources = join(desktopRoot, 'resources')
  const downloads = await readdir(join(desktopRoot, 'out/renderer/assets'))
  assert.ok(
    downloads.some((name) => name.endsWith('.js')) &&
      downloads.some((name) => name.endsWith('.css'))
  )
  for (const name of [
    'out/preload/index.js',
    'out/renderer/index.html',
    'resources/icon.png',
    'resources/tray/trayTemplate.png',
    'resources/bin/LICENSE',
    'resources/bin/NOTICE'
  ]) {
    const path = join(desktopRoot, name)
    await access(path, constants.R_OK)
    assert.ok(statSync(path).size > 0)
  }
  for (const name of [
    'MultiOrca',
    'Multica',
    'Multica-NOTICE',
    'Multica-EE',
    'Multica-server-EE',
    'Orca'
  ]) {
    assert.ok(statSync(join(resourcesRoot, 'licenses', `${name}.txt`)).size > 0)
  }
  const nativeAssets = [
    'multiorca/desktop/resources/bin/multica',
    'multiorca/desktop/resources/voice-engine/libonnxruntime.dylib',
    'multiorca/desktop/resources/voice-engine/libsherpa-onnx-c-api.dylib',
    'multiorca/desktop/resources/voice-engine/sherpa-onnx.node',
    'bin/orca-sidecar',
    'bin/orca-terminal-host'
  ]
  const signedTools = nativeAssets.map((name) => {
    const path = join(resources, name)
    arm64(path)
    return { name, signature: signature(path) }
  })
  const embeddedApps = [
    'Helpers/Orca Agents.app',
    'Resources/Orca Computer Use.app',
    'Resources/Orca Menu Bar.app'
  ].map((name) => ({ name, signature: signature(join(contents, name)) }))
  const orcaCli = join(resources, 'bin/orca')
  executable(orcaCli)
  assert.match(
    readFileSync(orcaCli, 'utf8'),
    /^ELECTRON="\$CONTENTS\/MacOS\/MultiOrca"$/m,
    'The Orca CLI launcher points outside the packaged product executable'
  )
  assert.ok(statSync(join(resources, 'app.asar.unpacked/out/cli/index.js')).size > 0)
  const multicaCli = join(desktopResources, 'bin/multica')
  executable(multicaCli)

  return {
    directory,
    binary,
    helperBinaries,
    crashpad,
    crashpadLauncher,
    orcaCli,
    multicaCli,
    static: {
      name: info.CFBundleDisplayName,
      identifier: appId,
      version: packageVersion,
      minimumMacOS: info.LSMinimumSystemVersion,
      codesignStrictDeep: true,
      outer,
      helpers,
      nestedFrameworks,
      embeddedApps,
      signedTools,
      crashpadSignature,
      fuses,
      sealedAsarHeaderMatches: true,
      packagedHostMatchesSource: true,
      bundledDesktop: lock.multica.tag
    }
  }
}

export { bundleInput, defaultBundle, root }

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  inspectBundle().then(
    (bundle) => console.log(JSON.stringify(bundle.static, null, 2)),
    (error) => {
      const summary = String(error.message)
        .replaceAll(root, '<checkout>/')
        .replaceAll(bundleInput, '<bundle>')
      console.error(summary)
      process.exitCode = 1
    }
  )
}
