import { processFailures } from './support/process-failures.mjs'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile
} from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { bundleInput, defaultBundle, inspectBundle, root } from './packaged.mjs'
import { startLoopback } from './support/loopback.mjs'

const seatbelt = '/usr/bin/sandbox-exec'
const timeout = 15_000
const observerHeartbeatTimeout = 3_000
const packaged =
  resolve(bundleInput) === resolve(root, defaultBundle) ? 'packaged-root' : 'packaged'
const output = join(root, '.cache/hostproof', packaged, 'isolated-lock')
const systemReadRestrictions = [
  'com.apple.SecurityServer',
  'com.apple.securityd',
  'com.apple.lsd.open',
  'com.apple.lsd.modifydb',
  'com.apple.cfprefsd.daemon',
  'com.apple.cfprefsd.agent'
]
const pathTools = [
  '/usr/bin/env',
  '/bin/bash',
  '/usr/bin/basename',
  '/usr/bin/dirname',
  '/usr/bin/readlink'
]

function policy({ root, home, bundle, node, canary, fixturePort, debuggerPort, executables }) {
  const literal = (value) => `(literal ${JSON.stringify(value)})`
  const subpath = (value) => `(subpath ${JSON.stringify(value)})`
  return `(version 1)
(allow default)
(deny network*)
${fixturePort ? `(allow network-outbound (remote ip "localhost:${fixturePort}"))` : ''}
${debuggerPort ? `(allow network-bind network-inbound (local ip "localhost:${debuggerPort}"))` : ''}
(allow network-bind network-inbound network-outbound (local unix-socket ${subpath(root)}))
(allow network-outbound (remote unix-socket ${subpath(root)}))
(deny file-write*)
(allow file-write* ${subpath(root)} (literal "/dev/null"))
(deny file-read* ${subpath(home)} ${subpath('/Library/Keychains')} ${literal(canary)})
(allow file-read-metadata ${subpath(home)})
(allow file-read* ${subpath(bundle)} ${literal(node)} ${subpath(root)})
(deny mach-lookup ${systemReadRestrictions.map((item) => `(global-name "${item}")`).join(' ')})
(deny process-exec)
(allow process-exec ${[node, ...executables].map(literal).join(' ')})
`
}

const preflight = `
const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const { connect } = require('node:net');
const { spawnSync } = require('node:child_process');
const [fixture, denied, canary, allowed] = process.argv.slice(1);
function operationDenied(error) { return ['EPERM', 'EACCES'].includes(error.code); }
function tryConnect(port) {
  return new Promise((resolve) => {
    const socket = connect(Number(port), '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve('connected'); });
    socket.once('error', (error) => resolve(error.code));
  });
}
(async () => {
  assert.equal(readFileSync(allowed, 'utf8'), 'fixture');
  writeFileSync(allowed, 'updated fixture');
  assert.throws(() => readFileSync(canary), operationDenied);
  assert.throws(() => writeFileSync(canary, 'outside'), operationDenied);
  const disabled = spawnSync('/usr/bin/true');
  assert.ok(disabled.error && operationDenied(disabled.error));
  if (fixture !== '0') assert.equal(await tryConnect(fixture), 'connected');
  assert.ok(['EPERM', 'EACCES'].includes(await tryConnect(denied)));
})().catch((error) => { console.error(error.message); process.exitCode = 1; });
`

const observerSource = `
ObjC.import('AppKit');
ObjC.import('CoreGraphics');
const stream = $.NSFileHandle.fileHandleWithStandardOutput;
function emit(value) {
  stream.writeData($(JSON.stringify(value) + '\\n').dataUsingEncoding($.NSUTF8StringEncoding));
}
const existing = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('io.github.multiorca');
let screenCapturePermission = null;
try {
  ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]);
  screenCapturePermission = Boolean($.CGPreflightScreenCaptureAccess());
} catch (_) {} // Diagnostic only. Do not request permission or capture the display.
emit({ kind: 'startup', existing: Number(existing.count), screenCapturePermission });
let previous = '';
let lastReport = 0;
while (true) {
  const foreground = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  const pid = !foreground || foreground.isNil() ? null : Number(foreground.processIdentifier);
  const entries = $.CGWindowListCopyWindowInfo(1, 0);
  const windowArray = entries ? ObjC.castRefToObject(entries) : null;
  const windowCount = windowArray && !windowArray.isNil() ? Number(windowArray.count) : null;
  const onScreen = new Set();
  for (let index = 0; index < windowCount; index += 1) {
    const window = ObjC.castRefToObject($.CFArrayGetValueAtIndex(entries, index));
    if (Number(ObjC.unwrap(window.objectForKey('kCGWindowLayer'))) === 0)
      onScreen.add(Number(ObjC.unwrap(window.objectForKey('kCGWindowOwnerPID'))));
  }
  const sample = { kind: 'sample', pid, windowCount, onScreen: [...onScreen].sort() };
  const encoded = JSON.stringify(sample);
  const now = Date.now();
  if (encoded !== previous || now - lastReport >= 250) {
    emit(sample);
    lastReport = now;
  }
  previous = encoded;
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.025));
}
`

async function until(label, get, time = timeout, signal) {
  const end = Date.now() + time
  let error
  do {
    try {
      const value = await get()
      if (value) return value
    } catch (caught) {
      error = caught
    }
    await delay(80)
  } while (Date.now() < end && !signal?.aborted)
  throw new Error(`Timed out waiting for ${label}`, { cause: error })
}

async function service() {
  const server = createServer((socket) => socket.end())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => server.close(resolve))
  }
}

function runInSandbox(policyPath, bin, args, env, cwd) {
  const run = spawnSync(seatbelt, ['-f', policyPath, bin, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 12_000
  })
  if (run.status !== 0)
    throw new Error(
      run.stderr?.trim() ||
        run.error?.message ||
        `Seatbelt command exited ${run.signal ?? run.status}`
    )
  return run.stdout.trim()
}

async function writeJson(path, value) {
  await writeFile(path, JSON.stringify(value) + '\n', { mode: 0o600 })
}

async function monitor(directory, env) {
  const path = join(directory, 'observe.js')
  await writeFile(path, observerSource)
  const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', path], {
    cwd: directory,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let exit, spawnError, startup, sample, lastSampleAt, candidate, observationFailure, heartbeat
  let sampleCount = 0
  let pending = ''
  let stderr = ''
  function details() {
    return {
      existingInstances: startup?.existing ?? null,
      screenCapturePermission: startup?.screenCapturePermission ?? null,
      windowListAvailable: Number.isInteger(sample?.windowCount),
      windowCount: sample?.windowCount ?? null,
      ordinaryWindowOwnerCount: sample?.onScreen.length ?? null,
      foregroundApplicationPresent: sample ? sample.pid !== null : null,
      sampleCount,
      observerExit: exit ?? null,
      observerSpawnError: spawnError ?? null,
      observerStderr: stderr.trim() || null
    }
  }
  function failObservation(message) {
    if (observationFailure || !candidate?.pid) return
    observationFailure = new Error(`${message}. Observer: ${JSON.stringify(details())}`)
    try {
      process.kill(-candidate.pid, 'SIGTERM')
    } catch (error) {
      if (error.code !== 'ESRCH') candidate.kill()
    }
  }
  const closed = new Promise((resolve) => {
    child.once('close', (status, signal) => {
      exit = { status, signal }
      failObservation('The macOS observer exited unexpectedly')
      resolve()
    })
  })
  child.on('error', (error) => {
    spawnError = error.message
    failObservation('The macOS observer could not run')
  })
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-2_000)
  })
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    const lines = (pending + chunk).split('\n')
    pending = lines.pop()
    for (const line of lines) {
      let message
      try {
        message = JSON.parse(line)
      } catch {
        failObservation('The macOS observer emitted invalid data')
        continue
      }
      if (message.kind === 'startup') startup = message
      if (message.kind !== 'sample') continue
      sample = message
      sampleCount += 1
      lastSampleAt = Date.now()
      if (!Number.isInteger(sample.windowCount)) {
        failObservation('CoreGraphics stopped returning its on-screen window list')
      } else if (
        candidate &&
        (sample.pid === candidate.pid || sample.onScreen.includes(candidate.pid))
      ) {
        failObservation('The packaged instance became visible or foreground')
      }
    }
  })
  async function stop() {
    candidate = undefined
    clearInterval(heartbeat)
    child.kill()
    await closed
  }
  try {
    const deadline = Date.now() + timeout
    while (!exit && !spawnError && Date.now() < deadline) {
      if (startup && sample && Number.isInteger(sample.windowCount)) break
      await delay(50)
    }
    assert.ok(
      startup && Number.isInteger(sample?.windowCount) && !exit && !spawnError,
      `The macOS observer could not establish a WindowServer sample: ${JSON.stringify(details())}`
    )
    assert.equal(startup.existing, 0, 'A MultiOrca instance is already running on this desktop')
  } catch (error) {
    await stop()
    throw error
  }
  console.log(`macOS observer ready: ${JSON.stringify(details())}`)
  return {
    guard(process) {
      candidate = process
      heartbeat = setInterval(() => {
        if (Date.now() - lastSampleAt > observerHeartbeatTimeout)
          failObservation('The macOS observer stopped sending window and foreground samples')
      }, 500)
    },
    assertHidden() {
      if (observationFailure) throw observationFailure
      assert.ok(
        !exit && Date.now() - lastSampleAt <= observerHeartbeatTimeout,
        `The macOS observer is unavailable: ${JSON.stringify(details())}`
      )
    },
    details,
    stop
  }
}

async function connectCdp(address) {
  const socket = new WebSocket(address)
  await once(socket, 'open')
  let next = 0
  const waiting = new Map()
  socket.addEventListener('message', ({ data }) => {
    const { id, result, error } = JSON.parse(data)
    if (id === undefined || !waiting.has(id)) return
    const waiter = waiting.get(id)
    waiting.delete(id)
    clearTimeout(waiter.timer)
    if (error) waiter.reject(new Error(error.message))
    else waiter.resolve(result)
  })
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++next
      const timer = setTimeout(
        () => {
          waiting.delete(id)
          reject(new Error(`Timed out calling ${method}`))
        },
        method === 'Page.captureScreenshot' ? 45_000 : 10_000
      )
      waiting.set(id, { timer, resolve, reject })
      socket.send(JSON.stringify({ id, method, params, sessionId }))
    })
  return { send, close: () => socket.close() }
}

async function surface(cdp, suffix) {
  const target = await until(`packaged target ${suffix}`, async () => {
    const { targetInfos } = await cdp.send('Target.getTargets')
    return targetInfos.find(({ url }) => decodeURI(url).endsWith(suffix))
  })
  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: true
  })
  const send = (method, params) => cdp.send(method, params, sessionId)
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    })
    if (exceptionDetails) throw new Error('The renderer evaluation failed')
    return result.value
  }
  return {
    targetId: target.targetId,
    evaluate,
    async click(selector) {
      const point = await evaluate(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        const bounds = element.getBoundingClientRect();
        if (!bounds.width || !bounds.height) throw new Error('Control is not visible');
        return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
      })()`)
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 })
      }
    },
    async capture(name) {
      console.log('Capturing packaged surface:', name)
      await until('a non-empty viewport for ' + name, () =>
        evaluate("document.readyState === 'complete' && innerWidth > 0 && innerHeight > 0")
      )

      const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true })
      const bytes = Buffer.from(data, 'base64')
      assert.ok(bytes.length > 1_000)
      await writeFile(join(output, name), bytes, { mode: 0o600 })
      return { file: name, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
    }
  }
}

async function verifyUI(cdp, fixture, capture, hidden) {
  const bar = await surface(cdp, '/multiorca/bar/index.html')
  const orca = await surface(cdp, '/app.asar/out/renderer/index.html')
  const current = async (mode) =>
    until(`selected ${mode} workspace`, () =>
      bar.evaluate(
        `document.querySelector('button[data-mode="${mode}"]').getAttribute('aria-pressed') === 'true'`
      )
    )
  await current('orca')
  const installedUpstreamCheck = await bar.evaluate("Boolean(document.querySelector('#check'))")
  if (installedUpstreamCheck) {
    await bar.click('#prefs')
    await until('the packaged upstream-check control', () =>
      bar.evaluate(
        "!document.querySelector('#shade').hidden && Boolean(document.querySelector('#check').getBoundingClientRect().height)"
      )
    )
    capture.push(await bar.capture('packaged-settings.png'))
    await bar.click('#close')
    await until('settings dismissed before capturing Orca', () =>
      bar.evaluate("document.querySelector('#shade').hidden && innerHeight === 44")
    )
  }
  const settings = await until('the isolated Orca preferences', () =>
    orca.evaluate(
      'window.api?.settings?.get().then(({ pluginSystemEnabled, pluginUpdatePolicy }) => ({ pluginSystemEnabled, pluginUpdatePolicy }))'
    )
  )
  assert.deepEqual(settings, { pluginSystemEnabled: false, pluginUpdatePolicy: 'manual' })
  capture.push(await orca.capture('orca-initial.png'))
  hidden()

  await bar.click('button[data-mode="multica"]')
  await current('multica')
  const guest = await surface(cdp, '/multiorca/desktop/out/renderer/index.html')
  await until('the bundled Multica sign-in', () =>
    guest.evaluate(
      "Boolean(document.querySelector('input[type=email]')) && /Multica/.test(document.body.innerText)"
    )
  )
  const apis = await guest.evaluate(
    "({config: window.desktopAPI.runtimeConfig, token: localStorage.getItem('multica_token') === null})"
  )
  assert.equal(apis.config.config.apiUrl, fixture.url)
  assert.ok(apis.config.ok && apis.token)
  const singleWidth = await guest.evaluate('innerWidth')
  capture.push(await guest.capture('multica-login.png'))
  hidden()

  await bar.click('button[data-mode="split"]')
  await current('split')
  await until('split guest width', () =>
    guest.evaluate(`innerWidth < ${singleWidth} && innerWidth > 250`)
  )
  capture.push(await bar.capture('split-toolbar.png'))
  capture.push(await guest.capture('split-multica.png'))
  await bar.click('button[data-mode="orca"]')
  await current('orca')
  await bar.click('button[data-mode="multica"]')
  await current('multica')
  const returned = await surface(cdp, '/multiorca/desktop/out/renderer/index.html')
  assert.equal(returned.targetId, guest.targetId)
  hidden()
  return {
    modes: ['orca', 'multica', 'split', 'orca', 'multica'],
    login: true,
    sameGuest: true,
    autoUpdateSettings: settings,
    installedUpstreamCheck
  }
}

async function verifyPackagedLock(userData, temp, pid) {
  const target = await readlink(join(userData, 'SingletonSocket'))
  const owner = await readlink(join(userData, 'SingletonLock'))
  assert.equal(basename(target), 'SingletonSocket')
  const directory = await realpath(dirname(target))
  assert.equal(dirname(directory), temp)
  assert.ok(owner.endsWith(`-${pid}`), 'The packaged Chromium singleton belongs to another process')
  const socket = await lstat(target)
  assert.ok(socket.isSocket(), 'The singleton is not a live Unix socket')
  return { heldByPackagedProcess: true, liveSocket: true, socketInTemporaryHome: true }
}

async function run() {
  const bundle = await inspectBundle()
  const fixture = await startLoopback()
  const sandbox = await mkdtemp(join(await realpath('/tmp'), 'mo-pkg-'))
  const outside = await mkdtemp(join(await realpath('/tmp'), 'multiorca-package-canary-'))
  const home = join(sandbox, 'home')
  const temp = join(sandbox, 'tmp')
  const userData = join(sandbox, 'profile')
  const canary = join(outside, 'canary')
  const control = join(sandbox, 'control')
  const env = {
    HOME: home,
    CFFIXED_USER_HOME: home,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    MAC_CHROMIUM_TMPDIR: temp,
    PATH: '/usr/bin:/bin',
    SHELL: '/bin/sh',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    ORCA_BACKGROUND_LAUNCH: '1',
    ORCA_E2E_HEADLESS: '1',
    ORCA_E2E_HOME_DIR: home,
    ORCA_E2E_USER_DATA_DIR: userData,
    ORCA_DISABLE_MACOS_LOGIN_SHELL: '1',
    MULTICA_DAEMON_AUTO_UPDATE: 'false',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null'
  }
  const result = {
    static: bundle.static,
    checks: {},
    screenshots: [],
    packagedSingleInstanceLock: true
  }
  const denied = await service()
  const reservation = await service()
  let reserved = true
  let watcher, child, closed, cdp, failure
  let logs = ''
  const fatal = processFailures()
  try {
    await mkdir(output, { recursive: true, mode: 0o700 })
    for (const dir of [join(home, '.multica'), temp, userData])
      await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(canary, 'outside fixture', { mode: 0o600 })
    await writeFile(control, 'fixture', { mode: 0o600 })
    const common = {
      root: sandbox,
      home: await realpath(homedir()),
      bundle: bundle.directory,
      node: await realpath(process.execPath),
      canary
    }
    const cliPolicy = join(sandbox, 'cli.sb')
    const uiPolicy = join(sandbox, 'ui.sb')
    const agents = join(
      bundle.directory,
      'Contents/Helpers/Orca Agents.app/Contents/MacOS/Orca Agents'
    )
    await writeFile(
      cliPolicy,
      policy({
        ...common,
        executables: [...pathTools, bundle.orcaCli, bundle.multicaCli, bundle.binary, agents]
      })
    )
    await writeFile(
      uiPolicy,
      policy({
        ...common,
        fixturePort: fixture.port,
        debuggerPort: reservation.port,
        executables: [
          bundle.binary,
          ...bundle.helperBinaries,
          bundle.crashpad,
          bundle.crashpadLauncher
        ]
      })
    )
    runInSandbox(
      cliPolicy,
      common.node,
      ['-e', preflight, '0', String(denied.port), canary, control],
      env,
      sandbox
    )
    const orca = runInSandbox(cliPolicy, bundle.orcaCli, ['--version'], env, sandbox)
    const multica = runInSandbox(
      cliPolicy,
      bundle.multicaCli,
      ['version', '--output', 'json'],
      env,
      sandbox
    )
    assert.ok(orca.includes(bundle.static.version), 'The Orca CLI returned an unexpected version')
    assert.equal(JSON.parse(multica).version, bundle.static.bundledDesktop.slice(1))
    result.checks.cli = { orca, multica: JSON.parse(multica).version, noNetwork: true }
    console.log(`Verified packaged CLI versions: ${orca}; Multica ${JSON.parse(multica).version}.`)
    await writeFile(control, 'fixture')
    runInSandbox(
      uiPolicy,
      common.node,
      ['-e', preflight, String(fixture.port), String(denied.port), canary, control],
      env,
      sandbox
    )
    // Exercise the exact executable path with the UI policy *before* launching Electron.
    // Electron's crashReporter.start spawns this separately from the regular Helper apps.
    runInSandbox(uiPolicy, bundle.crashpadLauncher, ['--version'], env, sandbox)
    result.checks.crashpadExecutable = true
    console.log('Verified the signed Crashpad helper under the packaged test policy.')
    result.checks.sandbox = {
      isolatedWrite: true,
      externalReadWriteDenied: true,
      unrelatedPortDenied: true,
      fixturePortAllowed: true,
      arbitraryProcessDenied: true
    }
    await writeJson(join(home, '.multica/desktop.json'), {
      schemaVersion: 1,
      apiUrl: fixture.url,
      appUrl: fixture.url,
      wsUrl: fixture.wsUrl
    })
    await writeJson(join(userData, 'orca-data.json'), {
      settings: {
        pluginSystemEnabled: false,
        pluginSystemDefaultedOn: true,
        pluginUpdatePolicy: 'manual',
        showMenuBarIcon: false,
        agentStatusHooksEnabled: false
      }
    })
    watcher = await monitor(sandbox, env)
    await reservation.close()
    reserved = false
    child = spawn(
      seatbelt,
      [
        '-f',
        uiPolicy,
        bundle.binary,
        // Chromium cannot install its process sandbox inside the verified outer profile.
        '--no-sandbox',
        '--no-proxy-server',
        '--use-mock-keychain',
        '--password-store=basic',
        '--disable-background-networking',
        '--disable-breakpad',
        '--disable-crash-reporter',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling',
        '--remote-debugging-address=127.0.0.1',
        `--remote-debugging-port=${reservation.port}`,
        `--user-data-dir=${userData}`,
        '--lang=en-US',
        '-ApplePersistenceIgnoreState',
        'YES'
      ],
      { cwd: sandbox, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    closed = once(child, 'close')
    watcher.guard(child)
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding('utf8').on('data', (chunk) => {
        fatal.observe(stream, chunk)
        logs = (logs + chunk).slice(-25_000)
      })
    const launch = new AbortController()
    const address = await Promise.race([
      until(
        'the candidate DevTools listener',
        () => {
          watcher.assertHidden()
          if (fatal.reason) throw new Error(fatal.reason)
          return /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-f0-9-]+)/.exec(
            logs
          )?.[1]
        },
        timeout,
        launch.signal
      ),
      closed.then(([code, signal]) => {
        launch.abort()
        throw new Error(`Packaged app exited before DevTools (${signal ?? code})`)
      })
    ])
    assert.equal(Number(new URL(address).port), reservation.port)
    result.checks.singleInstanceStartup = await verifyPackagedLock(userData, temp, child.pid)
    cdp = await connectCdp(address)
    result.checks.ui = await verifyUI(cdp, fixture, result.screenshots, watcher.assertHidden)
    result.checks.foreground = {
      hidden: true,
      candidateBecameForeground: false,
      ...watcher.details()
    }
    assert.deepEqual(fixture.forbidden, [])
    result.requests = fixture.requests
  } catch (error) {
    failure = error
  } finally {
    if (cdp) await Promise.race([cdp.send('Browser.close').catch(() => {}), delay(600)])
    cdp?.close()
    if (child?.pid) {
      for (const signal of ['SIGTERM', 'SIGKILL']) {
        try {
          process.kill(-child.pid, signal)
        } catch (error) {
          if (error.code !== 'ESRCH') failure ??= error
        }
        await Promise.race([closed.catch(() => {}), delay(400)])
      }
    }
    if (child?.pid && watcher) {
      try {
        watcher.assertHidden()
      } catch (error) {
        failure ??= error
      }
    }
    if (child) {
      result.checks.childProcesses = { fatal: fatal.reason ?? null }
      if (fatal.reason) failure ??= new Error(fatal.reason)
    }
    await watcher?.stop()
    await denied.close()
    if (reserved) await reservation.close()
    await fixture.close()
    assert.equal(await readFile(canary, 'utf8'), 'outside fixture')
    await rm(sandbox, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
    const redact = (value) =>
      String(value)
        .replaceAll(sandbox, '<fixture>')
        .replaceAll(outside, '<canary>')
        .replaceAll(root, '<checkout>/')
        .replaceAll(bundle.directory, '<bundle>')
        .replace(/ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-f0-9-]+/g, '<fixture-cdp>')
    if (failure)
      result.error = redact([failure.message, failure.cause?.message].filter(Boolean).join(': '))
    if (logs.includes('Failed to create socket directory')) {
      result.checks.singleInstanceStartup =
        'Chromium could not create its socket directory under the outer sandbox'
    }
    result.cleaned = true
    await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n', {
      mode: 0o600
    })
    await writeFile(join(output, 'electron.log'), redact(logs), { mode: 0o600 })
  }
  if (failure) throw new Error(result.error)
  console.log('Packaged process log checked for child crashes and Crashpad startup failures.')
  console.log('Packaged CLI and hidden workspace acceptance passed.')
}

run().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
