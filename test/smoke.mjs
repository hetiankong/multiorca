import { processFailures } from './support/process-failures.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, hostname, userInfo } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { observeForeground, prepareIsolation } from './support/isolation.mjs'
import { startLoopback } from './support/loopback.mjs'
import {
  activeTerminalText,
  terminalCommand,
  terminalGeometry,
  terminalState,
  terminalValue,
  watchTerminal
} from './support/terminal.mjs'
import { connectView } from './support/webcontents.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const appDirectory = join(root, '.build', 'orca')
const orcaPath = '/orca/out/renderer/index.html'
const barPath = '/multiorca/bar/index.html'
const multicaPath = '/desktop/out/renderer/index.html'
const size = { width: 1440, height: 900 }
const timeout = 30_000

function matchesPath(url, expected) {
  try {
    return new URL(url).pathname.endsWith(expected)
  } catch {
    return false
  }
}

async function until(label, get, predicate = Boolean, time = timeout) {
  const limit = Date.now() + time
  let latest
  let lastError
  do {
    try {
      latest = await get()
      if (predicate(latest)) return latest
      lastError = undefined
    } catch (error) {
      if (/Target page, context or browser has been closed/.test(error.message)) throw error
      lastError = error
    }
    await delay(80)
  } while (Date.now() < limit)
  throw new Error(`Timed out waiting for ${label}`, { cause: lastError })
}

function redact(text, isolation) {
  return [isolation?.root, root, homedir()]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .reduce((value, path) => value.replaceAll(path, '<test-path>'), String(text))
}

async function screenshot(page, output, name) {
  const target = join(output, name)
  const image = await page.screenshot({ path: target, timeout, animations: 'disabled' })
  assert.ok(image.length > 1024, `Screenshot ${name} was empty`)
  return { file: name, width: image.readUInt32BE(16), height: image.readUInt32BE(20) }
}

const readWindows = ({ BrowserWindow, WebContentsView }) => {
  function children(view) {
    return view.children.flatMap((child) => [
      ...(child instanceof WebContentsView
        ? [
            {
              id: child.webContents.id,
              url: child.webContents.getURL(),
              visible: child.getVisible(),
              bounds: child.getBounds()
            }
          ]
        : []),
      ...children(child)
    ])
  }
  return BrowserWindow.getAllWindows().map((window) => ({
    id: window.id,
    visible: window.isVisible(),
    focused: window.isFocused(),
    contentBounds: window.getContentBounds(),
    rendererId: window.webContents.id,
    url: window.webContents.getURL(),
    views: children(window.contentView)
  }))
}

async function onlyHiddenWindow(app) {
  const windows = await app.evaluate(readWindows)
  assert.equal(windows.length, 1, 'There must be exactly one native window')
  assert.ok(!windows[0].visible && !windows[0].focused, 'The native window must remain hidden')
  return windows[0]
}

function surface(window, urlSuffix) {
  return window.views.find((view) => matchesPath(view.url, urlSuffix))
}

async function attachView(app, suffix) {
  const view = await until(`native WebContentsView ${suffix}`, async () =>
    surface(await onlyHiddenWindow(app), suffix)
  )
  return connectView(app, view.id)
}

async function waitMode(bar, mode) {
  const seen = await until(
    `bar mode ${mode}`,
    () =>
      bar.evaluate(() => ({
        mode: document.body.dataset.mode,
        selected: [...document.querySelectorAll('button[data-mode][aria-pressed="true"]')].map(
          (button) => button.dataset.mode
        )
      })),
    (value) => value.mode === mode && value.selected.includes(mode)
  )
  assert.deepEqual(seen.selected, [mode], 'Exactly one mode button should be pressed')
}

async function clickMode(bar, mode) {
  await bar.click(`button[data-mode="${mode}"]`)
  await waitMode(bar, mode)
}

async function configureWindow(app, isolation) {
  const paths = await app.evaluate(({ app, BrowserWindow }, size) => {
    const activationEvents = []
    globalThis.multiorcaSmokeActivationEvents = activationEvents
    const watching = new Set()
    const watch = (window) => {
      if (watching.has(window.id)) return
      watching.add(window.id)
      for (const event of ['show', 'focus', 'enter-full-screen']) {
        window.on(event, () => activationEvents.push(event))
      }
    }
    app.on('browser-window-created', (_event, window) => watch(window))
    const windows = BrowserWindow.getAllWindows()
    windows.forEach(watch)
    const window = windows[0]
    if (!window || window.isVisible() || window.isFocused())
      throw new Error('Expected a hidden window')
    window.setContentSize(size.width, size.height)
    return {
      home: app.getPath('home'),
      nodeHome: process.env.HOME,
      userData: app.getPath('userData'),
      sessionData: app.getPath('sessionData'),
      electron: process.versions.electron,
      architecture: process.arch
    }
  }, size)
  assert.equal(paths.home, isolation.home)
  assert.equal(paths.nodeHome, isolation.home)
  assert.equal(paths.userData, isolation.userData)
  assert.ok(
    paths.sessionData === isolation.userData || paths.sessionData.startsWith(`${isolation.root}/`),
    'Chromium session storage escaped the disposable directory'
  )
  return { electron: paths.electron, architecture: paths.architecture }
}

async function checkOnboarding(orca, capture) {
  await orca.waitForFunction(() => Boolean(window.api?.onboarding), null, { timeout })
  let state = await orca.evaluate(() => window.api.onboarding.get())
  assert.equal(state.closedAt, null, 'A fresh profile should show open onboarding')
  const modal = orca.locator('[data-onboarding-modal]')
  await modal.waitFor({ state: 'visible', timeout })
  const title = modal.getByRole('heading').first()
  const firstTitle = await title.innerText()
  assert.match(firstTitle, /work with agents|代理|智能体/i)
  await capture(orca, '01-orca-onboarding.png')

  const terminal = modal
    .getByRole('radio', { name: /^Terminal\b|^终端/ })
    .or(modal.getByRole('button', { name: /^Terminal\b|^终端/ }))
  await terminal.click()
  await until(
    'terminal selection',
    async () =>
      (await terminal.getAttribute('aria-checked')) ??
      (await terminal.getAttribute('aria-pressed')),
    (selected) => selected === 'true'
  )
  await modal
    .locator('footer')
    .getByRole('button', { name: /^Continue\b|^继续/ })
    .click()
  await until(
    'the next onboarding step',
    () => title.innerText(),
    (value) => value !== firstTitle
  )

  await modal.getByRole('button', { name: /^Set up later$|^稍后设置$|^以后再设置$/ }).click()
  await modal.waitFor({ state: 'hidden', timeout })
  state = await until(
    'persisted onboarding completion',
    () => orca.evaluate(() => window.api.onboarding.get()),
    (value) => value.outcome === 'completed' && typeof value.closedAt === 'number'
  )
  assert.equal(
    await orca.evaluate(async () => (await window.api.settings.get()).agentDefaultSurface),
    'terminal'
  )
  return { outcome: state.outcome, lastCompletedStep: state.lastCompletedStep }
}

async function checkRealTerminal(orca, isolation) {
  await orca.waitForFunction(() => Boolean(window.api?.pty), null, { timeout })
  await watchTerminal(orca)
  const current = await terminalState(orca)
  if (!current?.hasPty) {
    await orca.keyboard.press('Meta+t')
  }
  const opened = await until(
    'the Home terminal PTY',
    () => terminalState(orca),
    (state) => state?.hasPty
  )
  const marker = `MO${randomUUID().slice(0, 6)}`
  await terminalCommand(
    orca,
    [
      `[ -t 0 ] && [ -t 1 ] && printf '%s:%s\\n' '${marker}T' "$(/usr/bin/tty)"`,
      `printf '%s:%s\\n' '${marker}P' "$$"`,
      `printf '%s:%s\\n' '${marker}H' "$HOME"`,
      `printf '%s:%s\\n' '${marker}C' "$(pwd -P)"`,
      `printf '%s:%s\\n' '${marker}B' "$(multiorca-smoke-command)"`,
      `printf '%s:%s\\n' '${marker}S' "$(/bin/stty size)"`
    ].join('; ')
  )
  const state = await until(
    'actual terminal command output',
    () => terminalState(orca),
    (latest) => Boolean(terminalValue(latest, `${marker}S`))
  )
  assert.equal(state.ptyId, opened.ptyId)
  const tty = terminalValue(state, `${marker}T`)
  assert.match(tty ?? '', /^\/dev\/ttys\w+$/)
  const pid = terminalValue(state, `${marker}P`)
  assert.match(pid ?? '', /^\d+$/)
  assert.ok(Number(pid) > 1)
  assert.equal(terminalValue(state, `${marker}H`), isolation.home)
  assert.equal(terminalValue(state, `${marker}C`), isolation.home)
  assert.equal(terminalValue(state, `${marker}B`), 'path-shim-ok')
  assert.match(terminalValue(state, `${marker}S`), /^[1-9]\d* [1-9]\d*$/)
  return { opened, marker, pid, tty, size: terminalValue(state, `${marker}S`) }
}

async function checkMulticaLogin(multica, fixture) {
  const controls = await until(
    'the official Multica sign-in form',
    () =>
      multica.evaluate(() => {
        const headings = [
          ...document.querySelectorAll('h1, h2, [role="heading"], [data-slot="card-title"]')
        ]
        const buttons = [...document.querySelectorAll('button')]
        const visible = (element) =>
          Boolean(element?.getBoundingClientRect().width && element.getBoundingClientRect().height)
        return {
          signIn: headings.some(
            (item) => /sign in to multica|登录\s*Multica/i.test(item.textContent) && visible(item)
          ),
          email: visible(document.querySelector('input[type="email"]')),
          google: buttons.some(
            (item) =>
              /continue with google|Google.*登录|继续使用 Google/i.test(item.textContent) &&
              visible(item)
          )
        }
      }),
    (value) => value.signIn && value.email && value.google
  )
  assert.deepEqual(controls, { signIn: true, email: true, google: true })
  const actual = await multica.evaluate(async (url) => {
    const config = window.desktopAPI.runtimeConfig
    const response = await fetch(`${url}/fixture-health`, { credentials: 'omit' })
    return {
      config,
      loggedIn: localStorage.getItem('multica_token') !== null,
      backendReachable: response.ok && (await response.json()).ready === true
    }
  }, fixture.url)
  assert.equal(actual.loggedIn, false)
  assert.ok(actual.backendReachable, 'Multica did not reach the isolated fixture')
  assert.deepEqual(actual.config, {
    ok: true,
    config: { schemaVersion: 1, apiUrl: fixture.url, wsUrl: fixture.wsUrl, appUrl: fixture.url }
  })
}

async function dismissReadmeNotices(orca) {
  const later = orca.getByRole('button', { name: /^(Later|稍后)$/ }).first()
  if (await later.isVisible()) {
    await later.click()
    await later.waitFor({ state: 'hidden', timeout: 5_000 })
  }
  const dismiss = orca.locator('[data-contextual-tour-dismiss]').first()
  for (let attempt = 0; attempt < 3 && (await dismiss.isVisible()); attempt += 1)
    await dismiss.click()
  assert.equal(
    await dismiss.isVisible(),
    false,
    'An onboarding tour would cover the README screenshot'
  )
  assert.equal(
    await later.isVisible(),
    false,
    'An onboarding notice would cover the README screenshot'
  )
}

function assertPublicCapture(text) {
  const blocked = [homedir(), hostname(), userInfo().username].filter((value) => value.length > 3)
  for (const value of blocked) {
    assert.ok(
      !text.toLowerCase().includes(value.toLowerCase()),
      'A README view contained local identity data'
    )
  }
  assert.doesNotMatch(text, /(?:file:\/\/|\/Users\/|\/private\/tmp\/|\/opt\/homebrew\/|~\/)/i)
}

async function captureReadmeSplit(orca, bar, multica, capture) {
  await dismissReadmeNotices(orca)
  await terminalCommand(
    orca,
    `PS1='multi> '; export PS1; printf '\\033[2J\\033[3J\\033[H'; printf '%s\\n' MultiOrca 'workspace ready'`
  )
  await clickMode(bar, 'split')
  await dismissReadmeNotices(orca)
  const terminalText = await until(
    'synthetic README terminal output and prompt',
    async () => activeTerminalText(await terminalState(orca)),
    (value) =>
      value.split(/\r?\n/).includes('workspace ready') && /multi>\s*$/.test(value.trimEnd())
  )
  assertPublicCapture(terminalText)
  assertPublicCapture(await orca.locator('body').innerText())
  assertPublicCapture(await bar.evaluate(() => document.body.innerText))
  assertPublicCapture(await multica.evaluate(() => document.body.innerText))
  assert.equal(
    await multica.evaluate(() => document.querySelector('input[type="email"]').value),
    ''
  )
  await capture(bar, '04-split-switcher.png')
  await capture(orca, '05-split-orca.png')
  await capture(multica, '06-split-multica.png')
}

async function checkSwitches(app, orca, bar, terminal, fixture, capture, checks) {
  const original = await onlyHiddenWindow(app)
  const orcaView = connectView(app, original.rendererId)
  const originalBar = surface(original, barPath)
  assert.ok(
    originalBar?.visible,
    'The native switcher WebContentsView is visible in the hidden window'
  )
  assert.equal(surface(original, multicaPath), undefined, 'Multica must load lazily')

  if (terminal)
    await terminalCommand(orca, `/bin/sleep 1; printf '%s:%s\\n' '${terminal.marker}W' "$$"`)
  await clickMode(bar, 'multica')
  const multica = await attachView(app, multicaPath)
  await checkMulticaLogin(multica, fixture)
  checks.multica = { officialLogin: true, localConfig: true }
  await capture(multica, '03-multica-sign-in.png')
  const single = surface(await onlyHiddenWindow(app), multicaPath)
  assert.ok(
    single?.visible && single.bounds.width >= 1_000,
    'Multica should occupy the full content area'
  )

  await multica.evaluate(() => document.querySelector('input[type="email"]').focus())
  await multica.modeKey('3')
  await waitMode(bar, 'split')
  const split = surface(await onlyHiddenWindow(app), multicaPath)
  assert.equal(split?.id, single.id)
  assert.ok(
    split?.visible && split.bounds.width >= 450 && split.bounds.width < single.bounds.width,
    'Split mode should resize the existing Multica view'
  )
  await until(
    'the Orca layout resized for split mode',
    () => orca.evaluate(() => document.body.getBoundingClientRect().width),
    (width) => width >= 450 && width < size.width
  )
  if (terminal) {
    const visible = (geometry) => geometry?.xtermHeightCssPx > 0 && geometry?.orcaPaneWidthCssPx > 0
    const usable = (geometry) =>
      visible(geometry) && geometry.xtermWidthCssPx >= 0.55 * geometry.orcaPaneWidthCssPx
    let geometry = await until('split PTY geometry', () => terminalGeometry(orca), visible)
    try {
      geometry = await until('usable split PTY width', () => terminalGeometry(orca), usable, 4_000)
    } finally {
      checks.splitLayout = geometry
    }
  }

  await multica.modeKey('Left')
  await waitMode(bar, 'multica')
  await multica.modeKey('1')
  await waitMode(bar, 'orca')
  for (let cycle = 0; cycle < 3; cycle += 1) {
    await orcaView.modeKey('2')
    await waitMode(bar, 'multica')
    await multica.modeKey('Right')
    await waitMode(bar, 'split')
    await clickMode(bar, 'orca')
    const current = await onlyHiddenWindow(app)
    const multicaView = surface(current, multicaPath)
    assert.equal(current.id, original.id)
    assert.equal(current.rendererId, original.rendererId)
    assert.equal(surface(current, barPath)?.id, originalBar.id)
    assert.equal(multicaView?.id, single.id)
    assert.equal(multicaView.visible, false)
    assert.equal(current.views.filter((view) => matchesPath(view.url, multicaPath)).length, 1)
  }
  if (terminal) {
    const returned = await until(
      'output from the backgrounded shell',
      () => terminalState(orca),
      (state) => terminalValue(state, `${terminal.marker}W`) === terminal.pid
    )
    assert.equal(returned.ptyId, terminal.opened.ptyId)
    assert.equal(returned.tabId, terminal.opened.tabId)
    assert.equal(returned.tabCount, terminal.opened.tabCount)
    await terminalCommand(orca, `printf '%s:%s\\n' '${terminal.marker}R' "$$"`)
    await until(
      'live input in the recovered terminal',
      () => terminalState(orca),
      (state) => terminalValue(state, `${terminal.marker}R`) === terminal.pid
    )
  }
  assert.deepEqual(await app.evaluate(() => globalThis.multiorcaSmokeActivationEvents), [])
  await capture(orca, '07-orca-after-switches.png')
  if (terminal) {
    await captureReadmeSplit(orca, bar, multica, capture)
    checks.readmeScreenshots = { syntheticTerminal: true, emptySignInField: true }
  }
  return {
    samePty: terminal ? true : null,
    sameShell: terminal ? true : null,
    repeatedCycles: 3,
    oneMulticaRenderer: true
  }
}

function isolatedProcesses(isolation) {
  const records = execFileSync('/bin/ps', ['-ww', '-axo', 'pid=,ppid=,command='], {
    encoding: 'utf8'
  })
    .split('\n')
    .flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line)
      return match ? [{ pid: Number(match[1]), parent: Number(match[2]), command: match[3] }] : []
    })
  const owned = new Set(
    records.filter(({ command }) => command.includes(`${isolation.root}/`)).map(({ pid }) => pid)
  )
  const byPid = new Map(records.map((record) => [record.pid, record]))
  function belongs(record) {
    while (record && record.pid > 1) {
      if (owned.has(record.pid)) return true
      record = byPid.get(record.parent)
    }
    return false
  }
  return records.filter(belongs).reverse()
}

function signalIsolated(processes, signal) {
  for (const { pid } of processes) {
    try {
      process.kill(pid, signal)
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
}

async function cleanupProcesses(isolation) {
  const remaining = isolatedProcesses(isolation)
  signalIsolated(remaining, 'SIGTERM')
  if (remaining.length) await delay(700)
  signalIsolated(isolatedProcesses(isolation), 'SIGKILL')
  await until(
    'isolated processes to exit',
    () => isolatedProcesses(isolation),
    (items) => !items.length,
    5_000
  )
}

async function run() {
  assert.equal(process.platform, 'darwin', 'This smoke test exercises the macOS integration')
  await Promise.all([
    access(join(appDirectory, 'out', 'main', 'index.js')),
    access(join(appDirectory, 'multiorca', 'host.cjs')),
    access(join(appDirectory, 'multiorca', 'bar', 'index.html'))
  ])
  const built = createRequire(join(appDirectory, 'package.json'))
  const { _electron } = built('playwright')
  const executable = built('electron')
  const cache = join(root, '.cache', 'smoke')
  await mkdir(cache, { recursive: true })
  const output = await mkdtemp(join(cache, 'run-'))
  const result = { ok: false, checks: {}, screenshots: [], errors: [] }
  const fixture = await startLoopback()
  let isolation
  let app
  let observer
  let pid
  let orca
  let electronLog = ''
  const fatal = processFailures()
  let stage = 'prepare isolation'
  const trackError = (label, error) => {
    const details = [error.stack ?? error.message ?? error, error.cause?.message]
      .filter(Boolean)
      .join('\n')
    result.errors.push({ stage: label, message: redact(details, isolation) })
  }
  const capture = async (page, name) =>
    result.screenshots.push(await screenshot(page, output, name))
  try {
    isolation = await prepareIsolation(executable, fixture, appDirectory)
    observer = await observeForeground(isolation)
    const canaryBefore = await stat(isolation.defaultMulticaConfig)
    result.checks.seatbelt = {
      fixtureReachable: true,
      unrelatedPortDenied: true,
      unrelatedWriteDenied: true
    }
    stage = 'launch hidden Electron'
    app = await _electron.launch({
      executablePath: isolation.executablePath,
      cwd: appDirectory,
      args: [
        // macOS will not initialize Chromium's second Seatbelt sandbox inside the verified test profile.
        '--no-sandbox',
        '--no-proxy-server',
        '--password-store=basic',
        '--use-mock-keychain',
        `--user-data-dir=${isolation.userData}`,
        '--remote-debugging-address=127.0.0.1',
        '--lang=en-US',
        appDirectory,
        '-ApplePersistenceIgnoreState',
        'YES'
      ],
      env: isolation.env,
      timeout: 90_000
    })
    pid = app.process().pid
    for (const stream of [app.process().stdout, app.process().stderr]) {
      stream?.setEncoding('utf8').on('data', (chunk) => {
        fatal.observe(stream, chunk)
        electronLog = `${electronLog}${chunk}`.slice(-24_000)
      })
    }
    await app.firstWindow({ timeout: 90_000 })
    result.checks.runtime = {
      ...(await configureWindow(app, isolation)),
      isolation: 'verified outer Seatbelt profile'
    }
    stage = 'attach the native switcher'
    const bar = await attachView(app, barPath)
    await waitMode(bar, 'orca')
    result.checks.switcher = { initialMode: 'orca', nativeView: true }
    stage = 'identify the Orca renderer'
    orca = await until('the Orca BrowserWindow renderer', () =>
      app
        .context()
        .pages()
        .find((page) => matchesPath(page.url(), orcaPath))
    )
    stage = 'fresh Orca onboarding'
    try {
      result.checks.onboarding = await checkOnboarding(orca, capture)
    } catch (error) {
      trackError(stage, error)
      const diagnostics = await orca
        .evaluate(async () => ({
          headings: [...document.querySelectorAll('h1,h2,[role="heading"]')]
            .slice(0, 8)
            .map((el) => el.textContent.trim()),
          onboarding: await window.api?.onboarding?.get(),
          dialogs: [...document.querySelectorAll('[role="dialog"]')].map((el) =>
            el.getAttribute('aria-label')
          ),
          text: document.body.innerText.slice(0, 300)
        }))
        .catch(() => null)
      if (diagnostics)
        result.orcaDiagnostics = JSON.parse(redact(JSON.stringify(diagnostics), isolation))
      await capture(orca, 'orca-startup-diagnostic.png').catch(() => {})
    }
    stage = 'real terminal and environment'
    let terminal
    try {
      terminal = await checkRealTerminal(orca, isolation)
      result.checks.terminal = {
        tty: terminal.tty,
        shellPid: Number(terminal.pid),
        size: terminal.size
      }
      await capture(orca, '02-orca-terminal.png')
    } catch (error) {
      trackError(stage, error)
    }
    stage = 'official Multica login and mode switching'
    result.checks.switching = await checkSwitches(
      app,
      orca,
      bar,
      terminal,
      fixture,
      capture,
      result.checks
    )
    stage = 'validate fixture boundaries'
    const canaryAfter = await stat(isolation.defaultMulticaConfig)
    assert.equal(await readFile(isolation.defaultMulticaConfig, 'utf8'), isolation.defaultCanary)
    assert.equal(canaryAfter.ino, canaryBefore.ino)
    assert.equal(canaryAfter.mtimeMs, canaryBefore.mtimeMs)
    const profiles = await readdir(join(isolation.home, '.multica', 'profiles')).catch((error) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const profile of profiles) assert.match(profile, /^multiorca-127\.0\.0\.1-\d+$/)
    assert.deepEqual(fixture.forbidden, [])
    Object.assign(result.checks.multica, { defaultProfileUnchanged: true, profiles })
  } catch (error) {
    trackError(stage, error)
  } finally {
    if (app && result.errors.length) {
      const snapshot = await Promise.race([
        app.evaluate(readWindows).catch(() => []),
        delay(2_000, [])
      ])
      result.contents = snapshot.map(({ visible, focused, url, views }) => ({
        visible,
        focused,
        url: redact(url, isolation),
        views: views.map(({ visible, url, bounds }) => ({
          visible,
          url: redact(url, isolation),
          bounds
        }))
      }))
      result.playwrightTargets = app
        .context()
        .pages()
        .map((page) => redact(page.url(), isolation))
    }
    const close = app?.close().catch((error) => trackError('close Electron', error))
    if (close) await Promise.race([close, delay(2_000)])
    if (observer)
      await observer
        .stop(pid)
        .then((outcome) => {
          result.checks.foreground = outcome
        })
        .catch((error) => trackError('observe macOS foreground', error))
    if (isolation)
      await cleanupProcesses(isolation)
        .then(() => rm(isolation.root, { recursive: true, force: true }))
        .catch((error) => trackError('clean up isolated processes', error))
    if (close) await Promise.race([close, delay(2_000)])
    await fixture.close()
    result.loopback = { requests: fixture.requests, forbidden: fixture.forbidden }
    if (fatal.reason) trackError('Electron child processes', new Error(fatal.reason))
    result.ok = result.errors.length === 0
    if (!result.ok && electronLog)
      await writeFile(join(output, 'electron.log'), redact(electronLog, isolation))
    await writeFile(join(output, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
    console.log(`Smoke ${result.ok ? 'passed' : 'failed'}. Results: ${join(output, 'result.json')}`)
    for (const error of result.errors) console.error(`${error.stage}: ${error.message}`)
    if (!result.ok) process.exitCode = 1
  }
}

run().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
