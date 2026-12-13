'use strict'

const assert = require('node:assert/strict')
const { mkdir, readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { app, BrowserWindow, dialog, shell } = require('electron')
const fixture = require('./arguments.json')

const { fixtureDir, userData } = fixture
const profileDir = join(process.env.HOME, '.multica', 'profiles', fixture.variant)
const activationEvents = []
const hostStatuses = []
let guest
let parent

assert.equal(process.env.ORCA_BACKGROUND_LAUNCH, '1')
assert.equal(process.cwd(), fixtureDir)
app.setActivationPolicy('accessory')
app.setPath('home', process.env.HOME)
app.setPath('userData', userData)
app.setPath('sessionData', userData)
app.setPath('temp', process.env.TMPDIR)
app.setPath('downloads', fixtureDir)
for (const argument of [
  'disable-background-networking',
  'no-proxy-server',
  'use-mock-keychain',
  'disable-component-update'
]) {
  app.commandLine.appendSwitch(argument)
}
app.commandLine.appendSwitch('password-store', 'basic')

for (const name of [
  'showOpenDialog',
  'showOpenDialogSync',
  'showSaveDialog',
  'showSaveDialogSync',
  'showMessageBox',
  'showMessageBoxSync',
  'showErrorBox'
]) {
  dialog[name] = () => {
    throw new Error(`Unexpected system dialog: ${name}`)
  }
}
for (const name of ['openExternal', 'openPath', 'showItemInFolder']) {
  shell[name] = () => {
    throw new Error(`Unexpected external shell action: ${name}`)
  }
}
app.on('browser-window-created', (_event, candidate) => {
  for (const name of ['show', 'focus', 'enter-full-screen'])
    candidate.on(name, () => activationEvents.push(name))
})

const runInRenderer = (fn, ...args) =>
  guest.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, false)

async function until(message, probe, match, waitMs = 25_000) {
  const deadline = Date.now() + waitMs
  let result
  do {
    result = await probe()
    if (match(result)) return result
    await delay(120)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${message}: ${JSON.stringify(result)}`)
}

const desktopStatus = () => runInRenderer(() => window.daemonAPI.getStatus())
async function health() {
  try {
    const response = await fetch(`http://127.0.0.1:${fixture.healthPort}/health`, {
      signal: AbortSignal.timeout(600)
    })
    const data = await response.json()
    assert.equal(data.profile, fixture.variant, 'A loopback listener returned a different profile')
    assert.equal(
      data.server_url,
      fixture.url,
      'A loopback listener returned a different server URL'
    )
    return data
  } catch (error) {
    if (error.name === 'TimeoutError' || error.cause?.code === 'ECONNREFUSED') return null
    throw error
  }
}

async function running(pidToReplace) {
  const status = await until(
    'managed daemon to report running',
    desktopStatus,
    (value) => value.state === 'running' && value.pid !== pidToReplace
  )
  const endpoint = await health()
  assert.ok(endpoint, 'The official daemon health endpoint is unavailable')
  assert.equal(endpoint.status, 'running')
  assert.ok(Number.isSafeInteger(endpoint.pid) && endpoint.pid > 1 && endpoint.pid !== process.pid)
  assert.equal(endpoint.pid, status.pid)
  assert.equal(endpoint.pid, Number(await readFile(join(profileDir, 'daemon.pid'), 'utf8')))
  const portRecord = JSON.parse(await readFile(join(profileDir, 'daemon.port'), 'utf8'))
  assert.deepEqual(portRecord, { port: fixture.healthPort, pid: endpoint.pid })
  assert.equal(endpoint.cli_version.replace(/^v/, ''), fixture.cliVersion)
  assert.equal(endpoint.launched_by, 'desktop')
  assert.equal(endpoint.active_task_count, 0)
  assert.deepEqual(endpoint.workspaces ?? [], [])
  assert.equal(status.profile, fixture.variant)
  assert.equal(status.serverUrl, fixture.url)
  assert.equal(status.externallyManaged, false)
  assert.equal(status.activeTaskCount, 0)
  assert.equal(status.workspaceCount, 0)
  assert.equal(status.daemonId, endpoint.daemon_id)
  assert.ok(status.daemonId, 'The daemon did not publish its instance identity')
  process.kill(status.pid, 0)
  return status
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
    return false
  }
}

async function checkDaemons() {
  assert.equal(await runInRenderer(() => window.daemonAPI.isCliInstalled()), true)
  assert.equal((await runInRenderer(() => window.daemonAPI.getPrefs())).autoStart, false)
  await until('the initial stopped state', desktopStatus, ({ state }) => state === 'stopped')
  await assert.rejects(
    runInRenderer((url) => window.daemonAPI.setTargetApiUrl(url + '/wrong'), fixture.url),
    /Select the configured API endpoint/
  )
  await runInRenderer(
    async ({ url, pat }) => {
      await window.daemonAPI.setTargetApiUrl(url)
      await window.daemonAPI.syncToken(pat, 'fixture-user')
      window.fixtureStatusEvents = []
      window.daemonAPI.onStatusChange(({ state }) => window.fixtureStatusEvents.push(state))
    },
    { url: fixture.url, pat: fixture.syntheticPat }
  )

  const config = JSON.parse(await readFile(join(profileDir, 'config.json'), 'utf8'))
  assert.equal(config.server_url, fixture.url)
  assert.ok(
    config.token === fixture.syntheticPat,
    'The generated profile did not store the synthetic credential'
  )
  assert.equal(
    (await readFile(join(profileDir, '.desktop-user-id'), 'utf8')).trim(),
    'fixture-user'
  )

  const start = await runInRenderer(() => window.daemonAPI.start())
  assert.ok(start.success, start.error)
  const first = await running()
  // The PID is returned by the per-run server/profile health check and the
  // private PID file before testing the real desktop's crash recovery.
  process.kill(first.pid, 'SIGKILL')
  await until(
    'the original daemon to disappear',
    () => isAlive(first.pid),
    (alive) => !alive
  )
  const recovered = await running(first.pid)
  assert.equal(recovered.daemonId, first.daemonId)

  const stopped = await runInRenderer(() => window.daemonAPI.stop())
  assert.ok(stopped.success, stopped.error)
  await until(
    'the recovered daemon process to exit',
    () => isAlive(recovered.pid),
    (alive) => !alive
  )
  await until('the desktop to report stopped', desktopStatus, ({ state }) => state === 'stopped')
  for (let observation = 0; observation < 7; observation += 1) {
    assert.equal(await health(), null, 'The daemon restarted after the explicit stop')
    await delay(1000)
  }
  const observed = await runInRenderer(() => window.fixtureStatusEvents)
  for (const status of ['starting', 'running', 'stopping', 'stopped']) {
    assert.ok(observed.includes(status), `Preload did not publish the ${status} event`)
  }
  assert.ok(hostStatuses.includes('running'))
  assert.ok(hostStatuses.includes('stopped'))
  return {
    initialState: 'stopped',
    started: true,
    recoveredWithNewPid: first.pid !== recovered.pid,
    recoveryPreservedIdentity: first.daemonId === recovered.daemonId,
    daemonVersion: fixture.cliVersion,
    profile: fixture.variant,
    port: fixture.healthPort,
    initialPid: first.pid,
    recoveredPid: recovered.pid,
    finalState: 'stopped',
    statusEvents: [...new Set(observed)]
  }
}

async function checkFilesAndVoice() {
  const directory = join(fixture.workspaces, 'file-fixture')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const local = await runInRenderer(
    async (target) => ({
      fixture: await window.desktopAPI.validateLocalDirectory(target),
      relative: await window.desktopAPI.validateLocalDirectory('relative-fixture'),
      missing: await window.desktopAPI.validateLocalDirectory(target + '/missing')
    }),
    directory
  )
  assert.deepEqual(local.fixture, { ok: true, is_git_repo: false })
  assert.deepEqual(local.relative, { ok: false, reason: 'not_absolute' })
  assert.deepEqual(local.missing, { ok: false, reason: 'not_found' })

  const destination = join(fixtureDir, 'fixture-download.txt')
  const downloaded = new Promise((resolve, reject) => {
    guest.webContents.session.once('will-download', (_event, item, contents) => {
      if (item.getURL() !== fixture.url + '/fixture-download' || contents !== guest.webContents) {
        item.cancel()
        reject(new Error('Unexpected native download'))
        return
      }
      item.setSavePath(destination)
      item.once('done', (_doneEvent, state) => resolve(state))
    })
  })
  await runInRenderer(
    (url) => window.desktopAPI.downloadURL(url + '/fixture-download'),
    fixture.url
  )
  assert.equal(await downloaded, 'completed')
  assert.equal(await readFile(destination, 'utf8'), fixture.downloadBody)

  const voice = await runInRenderer(async () => {
    const voice = window.desktopAPI.voice
    const models = await voice.listModels()
    const transcription = await voice.transcribe({
      modelId: 'unknown-fixture-model',
      language: 'en',
      samples: new Float32Array([0, 0])
    })
    const empty = await voice.history.list()
    const input = new Uint8Array([82, 73, 70, 70, 4, 0, 0, 0, 87, 65, 86, 69])
    const entry = await voice.history.save({
      audio: input,
      mimeType: 'audio/wav',
      durationMs: 250,
      keepDays: null
    })
    if (!entry) throw new Error('Could not save synthetic voice history')
    await voice.history.update(entry.id, { status: 'done', text: 'synthetic transcript' })
    const [saved] = await voice.history.list()
    const clips = await voice.history.audio(entry.id)
    const outcome = {
      modelShape: typeof models.engineAvailable === 'boolean' && Array.isArray(models.models),
      transcription,
      before: empty.length,
      matched:
        saved.id === entry.id &&
        saved.durationMs === 250 &&
        saved.status === 'done' &&
        saved.text === 'synthetic transcript',
      audio: Array.from(clips.audio),
      mimeType: clips.mimeType
    }
    await voice.history.remove(entry.id)
    return { ...outcome, after: (await voice.history.list()).length }
  })
  assert.deepEqual(voice, {
    modelShape: true,
    before: 0,
    matched: true,
    mimeType: 'audio/wav',
    transcription: { ok: false, reason: 'failed', error: 'invalid request' },
    audio: [82, 73, 70, 70, 4, 0, 0, 0, 87, 65, 86, 69],
    after: 0
  })
  return {
    directoryValidation: true,
    nativeDownloadCompared: true,
    voiceModelListing: true,
    unknownVoiceModelRejected: true,
    voiceHistoryRoundTrip: true
  }
}

async function run() {
  await app.whenReady()
  assert.equal(app.getPath('home'), process.env.HOME)
  assert.equal(app.getPath('userData'), userData)
  assert.equal(app.getPath('sessionData'), userData)
  assert.equal(app.getPath('temp'), process.env.TMPDIR)
  parent = new BrowserWindow({ show: false, focusable: false, skipTaskbar: true })
  const module = require(join(fixture.desktop, 'out/main/index.js'))
  await module.start({
    parent,
    configPath: fixture.configPath,
    mount(window) {
      guest = window
      window.view.setBounds({ x: 0, y: 0, width: 1024, height: 768 })
      parent.contentView.addChildView(window.view)
    },
    reveal() {},
    hide() {},
    key() {},
    badge() {},
    status(state) {
      hostStatuses.push(state)
    },
    login() {
      throw new Error('Unexpected browser login')
    }
  })
  await until(
    'the staged Multica renderer and its context-isolated preload',
    () =>
      runInRenderer(
        () =>
          typeof window.daemonAPI?.start === 'function' &&
          typeof window.desktopAPI?.voice?.listModels === 'function'
      ).catch(() => false),
    Boolean
  )
  assert.ok(guest.webContents.getURL().endsWith('/desktop/out/renderer/index.html'))
  assert.equal(await runInRenderer(() => localStorage.getItem('multica_token')), null)
  assert.equal(
    await runInRenderer(
      (port) =>
        fetch(`http://127.0.0.1:${port}/sandbox-negative-control`, {
          signal: AbortSignal.timeout(2000)
        }).then(
          () => false,
          () => true
        ),
      fixture.deniedPort
    ),
    true
  )
  const report = { lifecycle: await checkDaemons(), desktop: await checkFilesAndVoice() }
  assert.deepEqual(
    BrowserWindow.getAllWindows().map((win) => [win.isVisible(), win.isFocused()]),
    [[false, false]]
  )
  assert.deepEqual(activationEvents, [])
  await writeFile(
    join(fixtureDir, 'result.json'),
    JSON.stringify({ ...report, hiddenWindow: true })
  )
}

run().then(
  () => app.exit(0),
  (error) => {
    console.error(error.stack ?? error)
    app.exit(1)
  }
)
