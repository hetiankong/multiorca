import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { constants, readFileSync, realpathSync } from 'node:fs'
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { observeForeground } from './support/isolation.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const electronBundle = realpathSync(
  join(repo, '.build/orca/node_modules/electron/dist/Electron.app')
)
const electron = join(electronBundle, 'Contents/MacOS/Electron')
const desktop = realpathSync(join(repo, '.build/orca/multiorca/desktop'))
const cli = join(desktop, 'resources/bin/multica')
const node = realpathSync(process.execPath)
const seatbelt = '/usr/bin/sandbox-exec'
const syntheticPat = 'mul_fixture_only_not_a_real_credential'
const downloadBody = 'MultiOrca fixture download\n'

async function listen(server, port = 0) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  return server.address().port
}

function close(server) {
  return new Promise((resolve) => {
    server.close(resolve)
    server.closeAllConnections?.()
  })
}

async function reserveFixture() {
  const requests = []
  let sawNonFixtureAuthorization = false
  const api = createServer((request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname
    const method = request.method
    const authorized = request.headers.authorization === `Bearer ${syntheticPat}`
    if (request.headers.authorization && !authorized) sawNonFixtureAuthorization = true
    requests.push({ method, path, authorized })
    request.resume()
    if (method === 'GET' && path === '/fixture-download') {
      response.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Disposition': 'attachment; filename=fixture.txt'
      })
      response.end(downloadBody)
      return
    }
    if (method === 'POST' && path === '/api/tokens/current/renew') {
      response.writeHead(authorized ? 200 : 401, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ renewed: false }))
      return
    }
    if (method === 'GET' && ['/api/daemon/workspaces', '/api/workspaces'].includes(path)) {
      response.writeHead(authorized ? 200 : 401, { 'Content-Type': 'application/json' })
      response.end('[]')
      return
    }
    response.writeHead(method === 'OPTIONS' ? 204 : 404)
    response.end()
  })

  for (let attempt = 0; attempt < 25; attempt += 1) {
    const port = await listen(api)
    const url = `http://127.0.0.1:${port}`
    const profile = `multiorca-127.0.0.1-${port}`
    // Keep the prediction in sync with Desktop and the official CLI. Seatbelt
    // denies the CLI's arbitrary fallback port if another process wins the race.
    const healthPort = 19515 + (Buffer.from(profile).reduce((sum, byte) => sum + byte, 0) % 1000)
    const reservation = createTcpServer()
    try {
      await listen(reservation, healthPort)
      return {
        api,
        reservation,
        port,
        url,
        profile,
        healthPort,
        requests,
        hasUnexpectedAuthorization: () => sawNonFixtureAuthorization
      }
    } catch (error) {
      await close(api)
      if (error.code !== 'EADDRINUSE') throw error
    }
  }
  throw new Error('Could not reserve a vacant daemon health port')
}

function sandboxProfile(root, home, port, healthPort) {
  const quote = JSON.stringify
  const fixture = `(subpath ${quote(root)})`
  const daemonNetwork = healthPort
    ? `(allow network-bind network-inbound (local ip "localhost:${healthPort}"))
(allow network-outbound (remote ip "localhost:${healthPort}"))`
    : ''
  const daemonExec = healthPort
    ? `(literal ${quote(cli)}) (literal "/bin/sh")
  (literal ${quote(join(root, 'codex'))})`
    : ''
  return `(version 1)
(allow default)
(deny network*)
${daemonNetwork}
(allow network-outbound (remote ip "localhost:${port}"))
(deny file-write*)
(allow file-write* ${fixture} (literal "/dev/null"))
(deny file-read* (subpath ${quote(home)}) (subpath "/Library/Keychains"))
(allow file-read-metadata (subpath ${quote(home)}))
(allow file-read* (subpath ${quote(electronBundle)}) (subpath ${quote(desktop)}) (literal ${quote(node)}))
(deny process-exec)
(allow process-exec (subpath ${quote(electronBundle)}) (literal ${quote(node)}) ${daemonExec})
`
}

const probe = `
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const { connect } = require('node:net');
const [allowed, denied, canary, writable] = process.argv.slice(1);
function checkPort(port) {
  return new Promise((resolve) => {
    const connection = connect(Number(port), '127.0.0.1');
    connection.once('connect', () => { connection.destroy(); resolve('connected'); });
    connection.once('error', (error) => resolve(error.code));
  });
}
(async () => {
  assert.throws(() => readFileSync(canary), { code: 'EPERM' });
  assert.throws(() => writeFileSync(canary, 'escaped'), { code: 'EPERM' });
  assert.throws(() => execFileSync('/bin/launchctl', ['help']), { code: 'EPERM' });
  writeFileSync(writable, 'fixture control');
  assert.equal(await checkPort(allowed), 'connected');
  assert.equal(await checkPort(denied), 'EPERM');
})().catch((error) => { console.error(error.message); process.exitCode = 1; });
`

const foregroundObserver = `ObjC.import('AppKit');
const stream = $.NSFileHandle.fileHandleWithStandardError;
let last = -1;
while (true) {
  const current = Number($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier);
  if (current !== last) stream.writeData($(String(current) + '\\n').dataUsingEncoding($.NSUTF8StringEncoding));
  last = current;
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.025));
}
`

function processCommand(pid, env, cwd) {
  return spawnSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command='], {
    env,
    cwd,
    encoding: 'utf8'
  }).stdout?.trim()
}

async function cleanupOwnedDaemon(fixture, fixtureDir, env) {
  const pidPath = join(env.HOME, '.multica', 'profiles', fixture.profile, 'daemon.pid')
  const value = await readFile(pidPath, 'utf8').catch(() => '')
  if (!/^\d+\s*$/.test(value.trim())) return
  const pid = Number(value)
  const expected = (command) =>
    command?.startsWith(`${cli} daemon start --foreground`) &&
    command.split(' ').includes(fixture.profile)
  if (!expected(processCommand(pid, env, fixtureDir))) return
  const cwd = spawnSync('/usr/sbin/lsof', ['-Fn', '-a', '-p', String(pid), '-d', 'cwd'], {
    env,
    cwd: fixtureDir,
    encoding: 'utf8'
  }).stdout?.split('\n')
  assert.ok(
    cwd?.includes(`n${fixtureDir}`),
    'Refusing to signal a daemon outside the disposable fixture'
  )
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    if (!expected(processCommand(pid, env, fixtureDir))) return
    process.kill(pid, signal)
    for (let retry = 0; retry < 40; retry += 1) {
      if (!expected(processCommand(pid, env, fixtureDir))) return
      await delay(100)
    }
  }
  throw new Error('The fixture daemon did not terminate')
}

async function run() {
  assert.equal(process.platform, 'darwin', 'This test requires the macOS Seatbelt sandbox')
  await access(cli, constants.X_OK)
  const output = join(repo, '.cache', 'daemon')
  await mkdir(output, { mode: 0o700, recursive: true })
  const reportPath = join(output, 'result.json')
  await rm(reportPath, { force: true })
  const canaryDir = await mkdtemp(join(output, 'boundary-'))
  const fixtureDir = await mkdtemp(join(realpathSync('/tmp'), 'multiorca-daemon-'))
  const fixture = await reserveFixture()
  const denied = createTcpServer((connection) => {
    blockedFixtureConnections += 1
    connection.destroy()
  })
  let blockedFixtureConnections = 0
  const env = {
    HOME: join(fixtureDir, 'home'),
    TMPDIR: join(fixtureDir, 'tmp'),
    PATH: '/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    ORCA_BACKGROUND_LAUNCH: '1',
    MULTICA_CODEX_PATH: join(fixtureDir, 'codex'),
    MULTICA_DAEMON_AUTO_UPDATE: 'false',
    MULTICA_DAEMON_DEVICE_NAME: 'Fixture daemon',
    MULTICA_WORKSPACES_ROOT: join(fixtureDir, 'workspace')
  }
  const stdioPath = join(output, 'electron.log')
  let child, foreground, log, failure
  const logChunks = []
  let report
  try {
    const userData = join(fixtureDir, 'user-data')
    const profileFile = join(fixtureDir, 'sandbox.sb')
    const observer = join(fixtureDir, 'observe.js')
    const canary = join(canaryDir, 'canary')
    const profileName = fixture.profile.replace('multiorca-', 'desktop-')
    const defaults = join(env.HOME, '.multica')
    const standalone = join(defaults, 'profiles', profileName)
    for (const dir of [
      env.HOME,
      env.TMPDIR,
      env.MULTICA_WORKSPACES_ROOT,
      userData,
      standalone,
      join(userData, 'Multica')
    ]) {
      await mkdir(dir, { mode: 0o700, recursive: true })
    }
    const configPath = join(userData, 'Multica', 'server.json')
    const config = {
      schemaVersion: 1,
      apiUrl: fixture.url,
      appUrl: fixture.url,
      wsUrl: fixture.url.replace('http:', 'ws:')
    }
    await writeFile(configPath, JSON.stringify(config), { mode: 0o600 })
    const canaryText = '{"fixture":"untouched"}\n'
    const canaryFiles = [
      join(defaults, 'config.json'),
      join(standalone, 'config.json'),
      join(defaults, 'desktop_prefs.json')
    ]
    for (const file of [canary, ...canaryFiles]) await writeFile(file, canaryText, { mode: 0o600 })
    await writeFile(
      env.MULTICA_CODEX_PATH,
      '#!/bin/sh\n[ "$#" -eq 1 ] && [ "$1" = "--version" ] || exit 91\nprintf "codex-cli 0.200.0\\n"\n',
      { mode: 0o700 }
    )
    const deniedPort = await listen(denied)
    const args = {
      fixtureDir,
      userData,
      desktop,
      configPath,
      variant: fixture.profile,
      healthPort: fixture.healthPort,
      url: fixture.url,
      deniedPort,
      syntheticPat,
      downloadBody,
      workspaces: env.MULTICA_WORKSPACES_ROOT,
      cliVersion: JSON.parse(readFileSync(join(repo, 'versions.json'), 'utf8')).multica.tag.slice(1)
    }
    await writeFile(join(fixtureDir, 'arguments.json'), JSON.stringify(args), { mode: 0o600 })
    await copyFile(join(repo, 'test/daemon-harness.cjs'), join(fixtureDir, 'main.cjs'))
    await writeFile(
      join(fixtureDir, 'package.json'),
      '{"name":"multiorca-daemon-fixture","main":"main.cjs"}'
    )
    await writeFile(
      profileFile,
      sandboxProfile(fixtureDir, realpathSync(homedir()), fixture.port, fixture.healthPort),
      { mode: 0o600 }
    )
    await writeFile(observer, foregroundObserver, { mode: 0o600 })

    execFileSync(
      seatbelt,
      [
        '-f',
        profileFile,
        node,
        '-e',
        probe,
        String(fixture.port),
        String(deniedPort),
        canary,
        join(fixtureDir, 'sandbox-control')
      ],
      {
        cwd: fixtureDir,
        env,
        stdio: 'pipe',
        timeout: 5_000
      }
    )

    foreground = await observeForeground({ root: fixtureDir, home: env.HOME, observer })
    await close(fixture.reservation)
    // Chromium cannot initialize a second Seatbelt policy inside the verified outer policy.
    child = spawn(
      seatbelt,
      ['-f', profileFile, electron, '--no-sandbox', fixtureDir, `--user-data-dir=${userData}`],
      {
        cwd: fixtureDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      }
    )
    for (const pipe of [child.stdout, child.stderr])
      pipe.on('data', (chunk) => logChunks.push(chunk))
    const exit = once(child, 'close')
    const deadline = setTimeout(() => child.kill('SIGKILL'), 100_000)
    try {
      const [status, signal] = await exit
      assert.equal(status, 0, `The hidden Electron test failed (${signal ?? status})`)
    } finally {
      clearTimeout(deadline)
    }

    report = JSON.parse(await readFile(join(fixtureDir, 'result.json'), 'utf8'))
    for (const file of [canary, ...canaryFiles])
      assert.equal(await readFile(file, 'utf8'), canaryText)
    assert.deepEqual(await readdir(standalone), ['config.json'])
    assert.deepEqual((await readdir(join(defaults, 'profiles'))).sort(), [
      profileName,
      fixture.profile
    ])
    assert.equal(blockedFixtureConnections, 0, 'A subprocess reached the excluded loopback fixture')
    assert.ok(
      !fixture.hasUnexpectedAuthorization(),
      'The fixture received authorization other than its synthetic token'
    )
    const authenticated = fixture.requests.filter((request) => request.authorized)
    const startup = authenticated.map(({ method, path }) => `${method} ${path}`)
    const renew = 'POST /api/tokens/current/renew'
    const workspaces = 'GET /api/daemon/workspaces'
    assert.deepEqual(
      startup.filter((call) => call === renew || call === workspaces),
      [renew, workspaces, renew, workspaces]
    )
    assert.deepEqual(
      fixture.requests.filter(({ path }) => path === '/fixture-download'),
      [{ method: 'GET', path: '/fixture-download', authorized: false }]
    )
    report.mockCalls = startup
    report.profileCanariesUnchanged = true
  } catch (error) {
    failure = error
  } finally {
    await close(fixture.reservation)
    await close(denied)
    try {
      if (foreground) {
        const observed = await foreground.stop(child?.pid)
        if (report) report.foreground = observed
      }
    } catch (error) {
      failure ??= error
    }
    try {
      await cleanupOwnedDaemon(fixture, fixtureDir, env)
    } catch (error) {
      failure ??= error
    }
    await close(fixture.api)
    log = Buffer.concat(logChunks)
      .toString('utf8')
      .replaceAll(fixtureDir, '<fixture>')
      .replaceAll(repo, '<repo>')
    await writeFile(stdioPath, log, { mode: 0o600 })
    const daemonLog = await readFile(
      join(env.HOME, '.multica', 'profiles', fixture.profile, 'daemon.log'),
      'utf8'
    ).catch(() => '')
    await writeFile(
      join(output, 'daemon.log'),
      daemonLog.replaceAll(fixtureDir, '<fixture>').replaceAll(repo, '<repo>'),
      { mode: 0o600 }
    )
    await rm(canaryDir, { recursive: true, force: true })
    await rm(fixtureDir, { recursive: true, force: true })
  }
  if (failure) throw failure
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  console.log('Daemon lifecycle, recovery, profile isolation, and desktop file/voice IPC passed.')
}

export {
  close,
  desktop,
  electron,
  foregroundObserver,
  listen,
  node,
  probe,
  sandboxProfile,
  seatbelt
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch((error) => {
    console.error(error.message)
    if (error.stderr) console.error(String(error.stderr).trim())
    process.exitCode = 1
  })
}
