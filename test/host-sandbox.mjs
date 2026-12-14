import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants } from 'node:fs'
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../', import.meta.url))
const orca = join(repo, '.build/orca')
const electron = join(orca, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
const entry = join(orca, 'multiorca-test.cjs')
const ciParity = process.env.MULTIORCA_HOST_CI_PARITY === '1'
const output = join(repo, '.cache/hostproof', ciParity ? 'ci-parity' : '')
const quitTimeout = 75_000

async function observeForeground(root, env) {
  const script = join(root, 'observe.js')
  await writeFile(
    script,
    `
    ObjC.import('AppKit');
    const stream = $.NSFileHandle.fileHandleWithStandardError;
    let previous = -1;
    while (true) {
      const pid = Number($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier);
      if (pid !== previous) stream.writeData($(String(pid) + '\\n').dataUsingEncoding($.NSUTF8StringEncoding));
      previous = pid;
      $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.025));
    }
  `
  )
  const observer = spawn('/usr/bin/osascript', ['-l', 'JavaScript', script], {
    cwd: root,
    env,
    stdio: ['ignore', 'ignore', 'pipe']
  })
  const stopped = once(observer, 'close')
  let observed = ''
  observer.stderr.setEncoding('utf8').on('data', (chunk) => {
    observed += chunk
  })
  async function stop() {
    observer.kill()
    await stopped
  }
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (/^\d+\n/m.test(observed)) {
      return async (candidates) => {
        const alive = observer.exitCode === null
        await stop()
        assert.ok(alive, 'The foreground observer stopped before Electron')
        const visited = [...observed.matchAll(/^\d+$/gm)].map(([pid]) => Number(pid))
        assert.ok(
          candidates.every((candidate) => !visited.includes(candidate)),
          'Electron became the frontmost macOS app'
        )
        return { observedTransitions: visited.length - 1, candidateBecameForeground: false }
      }
    }
    await delay(25)
  }
  await stop()
  throw new Error('The macOS foreground observer did not start')
}

async function run() {
  assert.equal(process.platform, 'darwin', 'The host sandbox test requires macOS')
  await access(electron, constants.X_OK)
  await mkdir(output, { recursive: true, mode: 0o700 })
  await rm(join(output, 'result.json'), { force: true })
  const root = await mkdtemp(join(await realpath('/tmp'), 'multiorca-host-'))
  const home = join(root, 'home')
  const userData = join(root, 'user-data')
  const temp = join(root, 'tmp')
  const appData = join(root, 'app-data')
  const sessionData = join(root, 'session-data')
  const sourceConfig = join(home, '.multica/desktop.json')
  const result = join(root, 'result.json')
  const candidates = []
  const env = {
    HOME: home,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    PATH: '/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    CFFIXED_USER_HOME: home,
    ORCA_BACKGROUND_LAUNCH: '1',
    MULTIORCA_HOST_FIXTURE: root
  }
  const mockRequests = []
  const api = createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1')
    mockRequests.push({
      method: request.method,
      path: pathname,
      authorization: Boolean(request.headers.authorization)
    })
    request.resume()
    if (pathname === '/web-client' || pathname === '/web-next') {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'"
      })
      response.end(
        '<!doctype html><meta charset="utf-8"><title>(4) Anonymous Web fixture</title><main><h1>Anonymous Web fixture</h1><a href="/web-next">Continue to fixture page</a></main>'
      )
      return
    }
    if (pathname === '/host-proof') {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end('{"anonymous":true}')
      return
    }
    response.writeHead(request.method === 'OPTIONS' ? 204 : 404)
    response.end()
  })
  let observer,
    foreground,
    fixtureConfig,
    ownedEntry = false
  let failure, report
  const logs = []
  try {
    for (const directory of [join(home, '.multica'), userData, temp, appData, sessionData]) {
      await mkdir(directory, { recursive: true, mode: 0o700 })
    }
    const ready = once(api, 'listening')
    api.listen(0, '127.0.0.1')
    await ready
    const origin = `http://127.0.0.1:${api.address().port}`
    const config = {
      schemaVersion: 1,
      apiUrl: origin,
      appUrl: origin,
      wsUrl: origin.replace('http:', 'ws:') + '/ws'
    }
    fixtureConfig = JSON.stringify(config) + '\n'
    await writeFile(sourceConfig, fixtureConfig, { mode: 0o600 })
    await writeFile(
      join(root, 'blank.html'),
      '<!doctype html><html class="native-shell"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; base-uri \'none\'; form-action \'none\'"><title>Host fixture</title><body><div id="root"></div></body></html>'
    )
    await copyFile(join(repo, 'test/host-harness.cjs'), entry, constants.COPYFILE_EXCL)
    ownedEntry = true
    observer = await observeForeground(root, env)

    async function launch(mode, paths) {
      await writeFile(
        join(root, 'arguments.json'),
        JSON.stringify({ mode, origin, output, ciParity, ...paths })
      )
      const child = spawn(
        electron,
        [
          entry,
          `--user-data-dir=${paths.userData}`,
          '--lang=en-US',
          '--disable-background-networking',
          '--no-proxy-server',
          '--use-mock-keychain',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
          '--disable-renderer-backgrounding',
          '--disable-background-timer-throttling'
        ],
        {
          cwd: root,
          env: {
            ...env,
            HOME: paths.home,
            CFFIXED_USER_HOME: paths.home,
            TMPDIR: paths.temp,
            TMP: paths.temp,
            TEMP: paths.temp
          },
          stdio: ['ignore', 'pipe', 'pipe']
        }
      )
      candidates.push(child.pid)
      logs.push(
        Buffer.from(
          `\nHost ${mode} harness (${ciParity ? 'English, 1x' : 'system display profile'})\n`
        )
      )
      for (const pipe of [child.stdout, child.stderr]) pipe.on('data', (chunk) => logs.push(chunk))
      const exited = once(child, 'close')
      const deadline = setTimeout(() => child.kill('SIGKILL'), quitTimeout)
      try {
        const [code, signal] = await exited
        assert.equal(code, 0, `The hidden Electron ${mode} harness exited with ${signal ?? code}`)
      } finally {
        clearTimeout(deadline)
      }
      const summary = JSON.parse(await readFile(result, 'utf8'))
      await rm(result)
      return summary
    }

    report = await launch('desktop', { home, temp, appData, userData, sessionData })
    const webPaths = {}
    for (const [name, path] of Object.entries({ home, temp, appData, userData, sessionData })) {
      webPaths[name] = path + '-web'
      await mkdir(webPaths[name], { recursive: true, mode: 0o700 })
    }
    const webConfigDir = join(webPaths.userData, 'Multica')
    await mkdir(webConfigDir, { mode: 0o700 })
    await copyFile(
      join(userData, 'Multica', 'workspace-pins.json'),
      join(webConfigDir, 'workspace-pins.json'),
      constants.COPYFILE_EXCL
    )
    const webConfig = { ...config, appUrl: origin + '/web-client', client: 'web' }
    await writeFile(join(webConfigDir, 'server.json'), JSON.stringify(webConfig), { mode: 0o600 })
    report.web = await launch('web', webPaths)
    assert.equal(await readFile(sourceConfig, 'utf8'), fixtureConfig)
    assert.ok(
      mockRequests.some(({ path }) => path === '/host-proof'),
      'The local anonymous fixture was not reached'
    )
    assert.ok(
      mockRequests.every(({ authorization }) => !authorization),
      'A request carried authorization'
    )
    assert.deepEqual(
      mockRequests.filter(({ path }) => path.startsWith('/web-')).map(({ path }) => path),
      ['/web-client', '/web-next']
    )
    await assert.rejects(access(join(webPaths.home, '.multica')), { code: 'ENOENT' })
  } catch (error) {
    failure = error
  } finally {
    try {
      if (observer) foreground = await observer(candidates)
    } catch (error) {
      failure ??= error
    }
    if (api.listening) {
      await new Promise((resolve) => {
        api.close(resolve)
        api.closeAllConnections()
      })
    }
    if (ownedEntry) await rm(entry)
    await rm(root, { force: true, recursive: true })
    const log = Buffer.concat(logs)
      .toString('utf8')
      .replaceAll(root, '<fixture>')
      .replaceAll(repo, '<repo>/')
    await writeFile(join(output, 'electron.log'), log, { mode: 0o600 })
    if (failure && log) console.error(log.trim())
  }
  if (failure) throw failure
  Object.assign(report, {
    foreground,
    mockRequests,
    fixtureRemoved: true,
    temporaryEntryRemoved: true
  })
  await writeFile(join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n', {
    mode: 0o600
  })
  console.log('Hidden Chromium sandbox host integration passed.')
}

run().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
