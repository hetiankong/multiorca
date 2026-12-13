'use strict'
const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs/promises')
const childProcess = require('node:child_process')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { homedir } = require('node:os')
const { setTimeout: delay } = require('node:timers/promises')
const { app, BrowserWindow, session, shell, utilityProcess } = require('electron')

const fixture = process.env.MULTIORCA_HOST_FIXTURE
assert.ok(fixture && process.env.ORCA_BACKGROUND_LAUNCH === '1')
const options = require(join(fixture, 'arguments.json'))
assert.equal(homedir(), options.home)
assert.equal(app.commandLine.hasSwitch('no-sandbox'), false)
if (options.ciParity) {
  app.getPreferredSystemLanguages = () => ['en-US']
}
app.setActivationPolicy('accessory')
app.setAppPath(__dirname)
for (const key of ['home', 'temp', 'appData', 'userData', 'sessionData']) {
  app.setPath(key, options[key])
  assert.equal(app.getPath(key), options[key])
}
assert.equal(app.getAppPath(), __dirname)
const violations = []
const desktopRoot = join(__dirname, 'multiorca/desktop')
const cli = join(desktopRoot, 'resources/bin/multica')
const cliVersion = require(join(__dirname, 'multiorca/versions.json')).multica.tag.slice(1)
let versionProbes = 0
for (const method of [
  'exec',
  'execFile',
  'execFileSync',
  'execSync',
  'fork',
  'spawn',
  'spawnSync'
]) {
  childProcess[method] = (...args) => {
    if (
      method === 'execFile' &&
      args[0] === cli &&
      JSON.stringify(args[1]) === '["version","--output","json"]'
    ) {
      versionProbes += 1
      queueMicrotask(() => args[3](null, JSON.stringify({ version: cliVersion })))
      return
    }
    violations.push(`subprocess:${method}`)
    throw new Error('The anonymous host test forbids launching subprocesses')
  }
}
utilityProcess.fork = () => {
  violations.push('utility process')
  throw new Error('The anonymous host test forbids launching utility processes')
}
for (const method of ['openExternal', 'openPath', 'showItemInFolder']) {
  shell[method] = () => {
    violations.push(`system shell:${method}`)
    throw new Error('The anonymous host test forbids handing URLs or files to macOS')
  }
}
const blocked = new Set()
const desktopEntry = pathToFileURL(join(desktopRoot, 'out/renderer/index.html')).href
let failDesktop = false
function fixtureUrl(input) {
  const url = new URL(input)
  return url.origin === options.origin || url.origin === options.origin.replace('http:', 'ws:')
}
function allowWebRequest(context) {
  context.webRequest.onBeforeRequest((details, respond) => {
    const { protocol, hostname } = new URL(details.url)
    const allowed =
      !(failDesktop && details.url === desktopEntry) &&
      (['file:', 'data:', 'blob:', 'about:', 'devtools:'].includes(protocol) ||
        fixtureUrl(details.url))
    if (!allowed && hostname) blocked.add(hostname)
    respond({ cancel: !allowed })
  })
}
app.on('session-created', allowWebRequest)
const realFetch = globalThis.fetch
globalThis.fetch = (resource, init) => {
  if (!fixtureUrl(resource instanceof Request ? resource.url : resource)) {
    return Promise.reject(new Error('The anonymous host test permits only its loopback server'))
  }
  return realFetch(resource, { ...init, redirect: 'error' })
}
app.on('browser-window-created', (_event, window) => {
  if (window.isVisible()) violations.push('visible window at creation')
  window.on('show', () => violations.push('visible window'))
  window.on('focus', () => violations.push('focused window'))
})

let phase = 'fixture startup'
function begin(label) {
  phase = label
  console.log(`Host ${options.mode}: ${label}`)
}

async function waitFor(label, probe, timeout = 8_000) {
  const deadline = Date.now() + timeout
  let last
  do {
    try {
      last = await probe()
      if (last) return last
    } catch (error) {
      last = error.message
    }
    await delay(35)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${label} (${String(last)})`)
}

async function evaluate(view, expression, label = expression.slice(0, 100)) {
  try {
    return await view.executeJavaScript(expression)
  } catch (cause) {
    throw new Error(`Renderer ${view.id} failed to evaluate ${label}: ${cause.message}`, { cause })
  }
}
async function command(view, method, params = {}) {
  try {
    if (!view.debugger.isAttached()) view.debugger.attach('1.3')
    return await view.debugger.sendCommand(method, params)
  } catch (cause) {
    throw new Error(`Renderer ${view.id} failed ${method}: ${cause.message}`, { cause })
  }
}

async function screenshot(view, name) {
  const { data } = await command(view, 'Page.captureScreenshot', {
    format: 'png',
    fromSurface: true
  })
  const bytes = Buffer.from(data, 'base64')
  assert.ok(bytes.length > 1_000, `Empty screenshot: ${name}`)
  await fs.writeFile(join(options.output, `${name}.png`), bytes, { mode: 0o600 })
  console.log(`capture ${name}: ${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`)
}

async function click(view, selector) {
  const position = await waitFor(`clickable ${selector} in renderer ${view.id}`, async () => {
    const target = await evaluate(
      view,
      `(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        if (!element) return { reason: 'missing' };
        if (element.matches(':disabled') || element.closest('[inert], [aria-disabled=true]'))
          return { reason: 'disabled or inert' };
        if (getComputedStyle(element).visibility !== 'visible') return { reason: 'CSS visibility' };
        const box = element.getBoundingClientRect();
        if (!box.width || !box.height) return { reason: 'hidden or no layout bounds' };
        const left = Math.max(box.left, 0), right = Math.min(box.right, innerWidth);
        const top = Math.max(box.top, 0), bottom = Math.min(box.bottom, innerHeight);
        if (right <= left || bottom <= top) return { reason: 'outside the viewport' };
        const x = (left + right) / 2, y = (top + bottom) / 2;
        const hit = document.elementFromPoint(x, y);
        if (!element.contains(hit)) return { reason: 'covered by ' + (hit?.id || hit?.tagName || 'another surface') };
        return { point: { x, y } };
      })()`,
      `the click target ${selector}`
    )
    if (!target.point) throw new Error(`${selector} is ${target.reason}`)
    return target.point
  })
  await command(view, 'Input.dispatchMouseEvent', {
    ...position,
    type: 'mousePressed',
    button: 'left',
    clickCount: 1
  })
  await command(view, 'Input.dispatchMouseEvent', {
    ...position,
    type: 'mouseReleased',
    button: 'left',
    clickCount: 1
  })
}

function key(view, keyCode, modifiers = []) {
  view.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
  view.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
}

const barVisible = (view, selector) =>
  evaluate(view, `!document.querySelector(${JSON.stringify(selector)}).hidden`)

function waitForDialog(bar, shown, label = shown ? 'the settings dialog' : 'settings dismissal') {
  return waitFor(label, () =>
    evaluate(bar, `(async () => {
      const state = await window.multiOrca?.request('state');
      return state?.panel === ${shown} && document.querySelector('#shade')?.hidden === ${!shown};
    })()`, label)
  )
}

function waitForMode(bar, expected) {
  return waitFor(`the rendered ${expected} workspace`, () =>
    evaluate(bar, `(async () => {
      const state = await window.multiOrca?.request('state');
      const selected = document.querySelector('button[data-mode][aria-pressed="true"]');
      return state?.mode === ${JSON.stringify(expected)} && selected?.dataset.mode === state.mode;
    })()`, `${expected} workspace state and toolbar selection`)
  )
}

function waitForFocus(view, selector) {
  return waitFor(`focus on ${selector}`, () =>
    evaluate(view, `document.activeElement === document.querySelector(${JSON.stringify(selector)})`)
  )
}

async function verifyPresentation(view) {
  const presentation = await evaluate(
    view,
    '({ language: document.documentElement.lang, scale: devicePixelRatio })'
  )
  if (options.ciParity) assert.deepEqual(presentation, { language: 'en', scale: 1 })
  return presentation
}

async function emulateCiScale(view) {
  if (!options.ciParity) return
  // Override the scale only. Zero dimensions keep the viewport tied to its native view bounds.
  await command(view, 'Emulation.setDeviceMetricsOverride', {
    width: 0,
    height: 0,
    mobile: false,
    deviceScaleFactor: 1
  })
  await waitFor(`emulated 1x CSS scale in renderer ${view.id}`, () =>
    evaluate(view, 'devicePixelRatio === 1')
  )
}

function createFixtureWindow() {
  return new BrowserWindow({
    width: 1200,
    height: 800,
    useContentSize: true,
    show: false,
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: false
    }
  })
}

async function rendererProof(view) {
  const pid = view.getOSProcessId()
  const metric = await waitFor('renderer process metrics', () =>
    app.getAppMetrics().find((item) => item.pid === pid)
  )
  assert.equal(metric.sandboxed, true, 'The renderer lacks OS-level sandboxing')
  const exposed = await evaluate(
    view,
    '({require: typeof require, process: typeof process, multiOrca: typeof window.multiOrca, desktop: typeof window.desktopAPI, daemon: typeof window.daemonAPI})'
  )
  assert.equal(exposed.require, 'undefined')
  assert.equal(exposed.process, 'undefined')
  return { type: metric.type, sandboxed: metric.sandboxed, exposed }
}

async function run() {
  allowWebRequest(session.defaultSession)
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, respond) =>
    respond(false)
  )
  session.defaultSession.setPermissionCheckHandler(() => false)
  const win = createFixtureWindow()
  const orca = win.webContents
  const { attach } = require(join(app.getAppPath(), 'multiorca/host.cjs'))
  await win.loadFile(join(fixture, 'blank.html'))
  await emulateCiScale(orca)
  attach(win)
  const getBar = () =>
    win.contentView.children.find((view) => view.webContents?.getURL().endsWith('/bar/index.html'))
  const bar = (await waitFor('the production toolbar', getBar)).webContents
  const barState = () => evaluate(bar, "window.multiOrca?.request('state')")
  begin('Desktop toolbar and anonymous sign-in')
  await waitForMode(bar, 'orca')
  await emulateCiScale(bar)
  assert.equal((await barState()).source, 'desktop')
  const systemLanguage = app.getPreferredSystemLanguages()[0] || app.getLocale()
  assert.equal(
    await evaluate(bar, 'document.documentElement.lang'),
    systemLanguage.startsWith('zh') ? 'zh-CN' : 'en'
  )
  await screenshot(bar, 'toolbar')
  await click(bar, 'button[data-mode=multica]')
  await waitForMode(bar, 'multica')
  const guestChild = await waitFor('the production desktop view', () =>
    win.contentView.children.find((view) =>
      view.webContents?.getURL().endsWith('/desktop/out/renderer/index.html')
    )
  )
  const guest = guestChild.webContents
  const loginVisible = () =>
    evaluate(
      guest,
      "document.readyState === 'complete' && !!window.desktopAPI && !!document.querySelector('input[type=email]') && /Multica/.test(document.body.innerText)"
    )
  await waitFor('the anonymous desktop login UI', loginVisible)
  await emulateCiScale(guest)
  if (options.ciParity) {
    assert.match(await evaluate(guest, 'document.body.innerText'), /sign in to multica/i)
  }
  await screenshot(guest, 'multica-login')
  const guestUrl = guest.getURL()
  const barUrl = bar.getURL()
  const blankUrl = orca.getURL()
  const currentConfig = (await barState()).config
  const configOverride = join(options.userData, 'Multica', 'server.json')
  const report = { checks: [], presentation: await verifyPresentation(bar) }
  const layoutBounds = () => guestChild.getBounds()
  const mode = (expected) => waitForMode(bar, expected)
  const splitText = async () => {
    const { inset, width, zoom } = await evaluate(
      orca,
      '({inset: getComputedStyle(document.body).inset, width: innerWidth, zoom: devicePixelRatio})'
    )
    return { inset, width, zoom }
  }

  begin('desktop settings, IPC validation, and source override')
  await click(bar, '#prefs')
  await waitForDialog(bar, true)
  await screenshot(bar, 'settings')
  assert.equal(
    await evaluate(bar, "document.querySelector('input[name=apiUrl]').value"),
    options.origin
  )
  assert.ok(await evaluate(bar, "document.querySelector('#versions').textContent.includes('Orca')"))
  assert.deepEqual(await evaluate(guest, 'window.desktopAPI.runtimeConfig'), {
    ok: true,
    config: currentConfig
  })

  async function formUrl(value) {
    await evaluate(
      bar,
      `document.querySelector('input[name=apiUrl]').value = ${JSON.stringify(value)}`
    )
    await click(bar, 'button[type=submit]')
  }
  await formUrl('http://blocked.invalid')
  await waitFor('invalid settings feedback', () =>
    evaluate(bar, "document.querySelector('#result').textContent.length > 0")
  )
  assert.equal((await barState()).source, 'desktop')
  await assert.rejects(fs.access(configOverride), { code: 'ENOENT' })
  const overrideUrl = options.origin + '/override'
  await formUrl(overrideUrl)
  await waitFor(
    'the personal settings source',
    async () => (await barState()).source === 'personal'
  )
  const saved = JSON.parse(await fs.readFile(configOverride, 'utf8'))
  assert.deepEqual(saved, { ...currentConfig, apiUrl: overrideUrl, client: 'desktop' })
  assert.equal(
    await evaluate(guest, 'window.desktopAPI.runtimeConfig.config.apiUrl'),
    options.origin
  )
  await click(bar, '#reset')
  await waitFor('the default settings source', async () => (await barState()).source === 'desktop')
  assert.deepEqual((await barState()).config, currentConfig)
  await assert.rejects(fs.access(configOverride), { code: 'ENOENT' })
  key(bar, 'Escape')
  await waitForDialog(bar, false, 'Escape dismisses settings')
  const rejectedWhileClosed = await evaluate(
    bar,
    "window.multiOrca.request('save', null).then(() => false, error => /Settings are closed/.test(error.message))"
  )
  assert.equal(rejectedWhileClosed, true)
  begin('reopen desktop settings and persist the tray preference')
  await click(bar, '#prefs')
  await waitForDialog(bar, true, 'the reopened settings dialog')
  const stateFile = join(options.userData, 'multiorca.json')
  await click(bar, '#tray')
  await waitFor('enabled tray preference', async () => {
    const saved = JSON.parse(await fs.readFile(stateFile, 'utf8'))
    return (await barState()).tray && saved.tray
  })
  await click(bar, '#tray')
  await waitFor('disabled tray preference', async () => {
    const saved = JSON.parse(await fs.readFile(stateFile, 'utf8'))
    return !(await barState()).tray && !saved.tray
  })
  await click(bar, '#close')
  await waitForDialog(bar, false)
  report.checks.push(
    'Settings validation, saved override, restart boundary, default reset, Escape, and persisted tray preference'
  )

  begin('type the anonymous draft and exercise the desktop split layout')
  const draft = 'draft@example.invalid'
  await click(guest, 'input[type=email]')
  await waitForFocus(guest, 'input[type=email]')
  await command(guest, 'Input.insertText', { text: draft })
  await waitFor('the draft input value', async () =>
    (await evaluate(guest, "document.querySelector('input[type=email]').value")) === draft
  )
  await evaluate(orca, "window.fixtureSession = { editor: 'unsaved' }")
  const [width, height] = win.getContentSize()
  assert.deepEqual(layoutBounds(), { x: 0, y: 44, width, height: height - 44 })
  key(guest, '3', ['control', 'meta'])
  await mode('split')
  assert.deepEqual(layoutBounds(), { x: width / 2, y: 44, width: width / 2, height: height - 44 })
  await screenshot(guest, 'split-multica')
  await screenshot(bar, 'split-toolbar')
  await click(bar, '#ratio')
  await waitForFocus(bar, '#ratio')
  key(bar, 'End')
  await waitFor('maximum split ratio', async () => (await barState()).ratio === 0.72)
  assert.equal(layoutBounds().x, Math.round(width * 0.72))
  key(bar, 'Home')
  await waitFor('minimum split ratio', async () => (await barState()).ratio === 0.28)
  assert.equal(layoutBounds().x, Math.round(width * 0.28))
  await evaluate(
    bar,
    "document.querySelector('#ratio').value = '62'; document.querySelector('#ratio').dispatchEvent(new Event('input', { bubbles: true }))"
  )
  await waitFor('62% split ratio', async () => (await barState()).ratio === 0.62)
  assert.deepEqual(layoutBounds(), { x: 744, y: 44, width: 456, height: height - 44 })
  await waitFor(
    'the left pane right inset',
    async () => (await splitText()).inset === '44px 456px 0px 0px'
  )
  win.setContentSize(1000, 700)
  await waitFor('split resize', () => layoutBounds().x === 620)
  assert.deepEqual(layoutBounds(), { x: 620, y: 44, width: 380, height: 656 })
  await waitFor(
    'the resized left pane right inset',
    async () => (await splitText()).inset === '44px 380px 0px 0px'
  )
  key(bar, 'Right', ['control', 'meta'])
  await mode('orca')
  assert.equal(guestChild.getVisible(), false)
  key(orca, 'Left', ['control', 'meta'])
  await mode('split')
  key(orca, '2', ['control', 'meta', 'shift'])
  await delay(100)
  assert.equal((await barState()).mode, 'split')
  key(orca, '2', ['control', 'meta'])
  await mode('multica')
  key(guest, '1', ['control', 'meta'])
  await mode('orca')
  await click(bar, 'button[data-mode=split]')
  await mode('split')
  assert.equal(guestChild.getVisible(), true)
  assert.equal(guestChild.webContents.id, guest.id)
  assert.equal(await evaluate(guest, "document.querySelector('input[type=email]').value"), draft)
  assert.equal(await evaluate(orca, 'window.fixtureSession.editor'), 'unsaved')
  await waitFor('persisted workspace and ratio', async () => {
    const saved = JSON.parse(await fs.readFile(stateFile, 'utf8'))
    return saved.mode === 'split' && saved.ratio === 0.62
  })
  report.checks.push(
    'Hidden workspace click and shortcut dispatch, split ratio and resizing, current view and draft retention'
  )
  begin('desktop zoom in, out, and reset')
  const zoom = { orca: orca.getZoomLevel(), before: guest.getZoomLevel() }
  key(guest, '=', ['meta'])
  await waitFor('Multica zoom in', () => guest.getZoomLevel() > zoom.before)
  zoom.increment = guest.getZoomLevel() - zoom.before
  key(guest, '-', ['meta'])
  await waitFor('Multica zoom out', () => guest.getZoomLevel() === zoom.before)
  key(guest, '=', ['meta'])
  await waitFor('Multica zoom before reset', () => guest.getZoomLevel() > zoom.before)
  key(guest, '0', ['meta'])
  await waitFor('Multica zoom reset', () => guest.getZoomLevel() === 0)
  assert.equal(orca.getZoomLevel(), zoom.orca)
  assert.equal(zoom.increment, 0.5, 'A single Multica shortcut must apply a single zoom increment')
  report.checks.push('Multica zoom in, out, reset, and Orca zoom independence')
  console.log('Multica zoom increment:', zoom.increment)

  begin('desktop isolation, navigation limits, and toolbar IPC')
  const marker = 'http://blocked.invalid'
  const endpointRejected = await evaluate(
    guest,
    `window.daemonAPI.setTargetApiUrl(${JSON.stringify(marker)}).then(() => false, error => /Select the configured API endpoint/.test(error.message))`
  )
  assert.equal(endpointRejected, true)
  assert.deepEqual(await evaluate(guest, 'window.updater.getPreferences()'), {
    automaticUpdates: false
  })
  assert.notEqual(orca.session, bar.session)
  assert.notEqual(orca.session, guest.session)
  assert.notEqual(bar.session, guest.session)
  const unintendedNetwork = await evaluate(
    guest,
    `fetch(${JSON.stringify(marker)}).then(() => true, () => false)`
  )
  assert.equal(unintendedNetwork, false)
  await evaluate(guest, `void location.assign(${JSON.stringify(options.origin + '/host-proof')})`)
  await delay(80)
  assert.equal(guest.getURL(), guestUrl)
  await evaluate(bar, `void location.assign(${JSON.stringify(blankUrl)})`)
  await delay(80)
  assert.equal(bar.getURL(), barUrl)
  assert.equal(await evaluate(bar, "window.open('about:blank') === null"), true)

  // A browser-process navigation bypasses the UI guard. The bar still cannot
  // invoke its IPC handler from any other document with the same preload.
  await bar.loadURL(blankUrl)
  await waitFor('the toolbar preload on the untrusted document', () =>
    evaluate(bar, `location.href === ${JSON.stringify(blankUrl)} && !!window.multiOrca`)
  )
  const wrongDocumentRejected = await evaluate(
    bar,
    "window.multiOrca.request('state').then(() => false, error => /Unexpected toolbar sender/.test(error.message))"
  )
  assert.equal(wrongDocumentRejected, true)
  await bar.loadURL(barUrl)
  await mode('split')
  report.checks.push(
    'Isolated preload APIs, isolated sessions, navigation guard, wrong-document IPC, and endpoint rejection'
  )

  begin('blocked desktop load and recovery through Retry')
  const loadingEvents = []
  for (const name of ['did-start-navigation', 'did-fail-load', 'did-finish-load']) {
    guest.on(name, () => {
      const trace = { name, url: guest.getURL(), toolbarHeight: getBar().getBounds().height }
      loadingEvents.push(trace)
      console.log('desktop navigation:', JSON.stringify(trace))
    })
  }
  failDesktop = true
  const failureEvent = once(guest, 'did-fail-load', { signal: AbortSignal.timeout(8_000) })
  guest.reload()
  const [, failureCode, , failedUrl, mainFrame] = await failureEvent
  assert.equal(failureCode, -20)
  assert.equal(failedUrl, desktopEntry)
  assert.equal(mainFrame, true)
  await waitFor(
    'failed load overlay',
    async () => (await barState()).failed && (await barVisible(bar, '#failure'))
  )
  await delay(250)
  assert.equal((await barState()).failed, true, 'The error page cleared the failure before Retry')
  assert.equal(
    getBar().getBounds().height,
    700,
    'The toolbar cannot expose its Retry control at strip height'
  )
  await screenshot(bar, 'load-failure')
  failDesktop = false
  const retryStart = loadingEvents.length
  await click(bar, '#retry')
  await waitFor('Retry finishes a new desktop navigation', () =>
    loadingEvents.slice(retryStart).some(({ name }) => name === 'did-finish-load')
  )
  await waitFor('login UI recovered after Retry', loginVisible)
  await waitFor('Retry clears failure overlay', async () =>
    (await barState()).failed === false && !(await barVisible(bar, '#failure'))
  )
  assert.equal(await evaluate(orca, 'window.fixtureSession.editor'), 'unsaved')
  await screenshot(guest, 'recovered-login')
  report.loadingEvents = loadingEvents.map(({ name, toolbarHeight }) => ({ name, toolbarHeight }))
  report.checks.push(
    'Real blocked Chromium navigation, visible error, Retry, and recovered desktop'
  )
  const renderers = {}
  for (const [name, view] of Object.entries({ orca, bar, guest })) {
    renderers[name] = await rendererProof(view)
  }
  assert.deepEqual(
    Object.values(renderers).map(({ exposed }) => [exposed.multiOrca, exposed.desktop]),
    [
      ['undefined', 'undefined'],
      ['object', 'undefined'],
      ['undefined', 'object']
    ]
  )
  const response = await evaluate(
    guest,
    `fetch(${JSON.stringify(options.origin + '/host-proof')}).then(response => response.json())`
  )
  assert.deepEqual(response, { anonymous: true })
  assert.ok(!win.isVisible())
  assert.deepEqual(violations, [])
  assert.ok(versionProbes > 0, 'The CLI version check was exercised without spawning a process')
  await fs.writeFile(
    join(fixture, 'result.json'),
    JSON.stringify({ ...report, renderers, hidden: true, zoom, blockedHosts: [...blocked] })
  )
}

async function runWeb() {
  begin('Web-only toolbar, settings, and session')
  allowWebRequest(session.defaultSession)
  const win = createFixtureWindow()
  const { attach } = require(join(app.getAppPath(), 'multiorca/host.cjs'))
  await win.loadFile(join(fixture, 'blank.html'))
  attach(win)
  const bar = (
    await waitFor('the Web-mode toolbar', () =>
      win.contentView.children.find((view) =>
        view.webContents?.getURL().endsWith('/bar/index.html')
      )
    )
  ).webContents
  const barState = () => evaluate(bar, "window.multiOrca?.request('state')")
  const state = await waitFor('persisted Web client preference', async () => {
    const value = await barState()
    return value?.client === 'web' && value
  })
  assert.equal(state.source, 'personal')
  await waitForMode(bar, 'orca')
  await emulateCiScale(bar)
  const presentation = await verifyPresentation(bar)
  await click(bar, '#prefs')
  await waitForDialog(bar, true)
  await waitFor(
    'Web-specific settings',
    async () =>
      (await barVisible(bar, '#shade')) &&
      evaluate(
        bar,
        "document.querySelector('#client').value === 'web' && document.querySelector('#manage').hidden && document.querySelector('#tray').closest('label').hidden"
      )
  )
  await screenshot(bar, 'web-settings')
  await click(bar, '#close')
  await waitForDialog(bar, false)
  await click(bar, 'button[data-mode=multica]')
  await waitForMode(bar, 'multica')
  const address = options.origin + '/web-client'
  const view = (
    await waitFor('the anonymous Web guest', () =>
      win.contentView.children.find((item) => item.webContents?.getURL() === address)
    )
  ).webContents
  await waitFor('Web guest visibly loaded', () =>
    evaluate(view, "document.querySelector('h1').textContent === 'Anonymous Web fixture'")
  )
  await emulateCiScale(view)
  await waitFor('the Web status and unread badge', async () => {
    const value = await barState()
    return value.status === 'web' && value.count === 4
  })
  await screenshot(view, 'web-client')
  const orca = await rendererProof(win.webContents)
  const web = await rendererProof(view)
  for (const proof of [orca, web]) {
    assert.ok(Object.values(proof.exposed).every((value) => value === 'undefined'))
  }
  assert.equal(view.getLastWebPreferences().preload, undefined)
  assert.equal(win.webContents.getLastWebPreferences().preload, undefined)
  assert.notEqual(view.session, bar.session)
  assert.notEqual(view.session, win.webContents.session)
  assert.equal(
    require.cache[join(desktopRoot, 'out/main/index.js')],
    undefined,
    'Web started the Desktop native module'
  )
  assert.equal(versionProbes, 0, 'Web triggered the Desktop CLI version check')
  assert.equal(view.getZoomLevel(), 0)
  key(view, '=', ['meta'])
  await waitFor('one Web zoom increment', () => view.getZoomLevel() === 0.5)
  key(view, '0', ['meta'])
  await waitFor('Web zoom reset', () => view.getZoomLevel() === 0)
  begin('Web-only same-origin navigation and the external navigation guard')
  await click(view, 'a')
  const next = options.origin + '/web-next'
  await waitFor('same-origin Web navigation', () =>
    evaluate(view, `location.href === ${JSON.stringify(next)} && document.readyState === 'complete'`)
  )
  await evaluate(view, "void location.assign('https://blocked.invalid/')")
  await delay(100)
  assert.equal(view.getURL(), next)
  assert.equal(await evaluate(view, "window.open('https://blocked.invalid/') === null"), true)
  assert.equal(BrowserWindow.getAllWindows().length, 1)
  assert.ok(!win.isVisible())
  assert.deepEqual(violations, [])
  await fs.writeFile(
    join(fixture, 'result.json'),
    JSON.stringify({
      guest: web,
      orca,
      presentation,
      desktopModuleLoaded: false,
      cliVersionProbes: versionProbes,
      hidden: true,
      sameOriginNavigation: true,
      externalNavigationBlocked: true,
      externalPopupBlocked: true
    })
  )
}

app
  .whenReady()
  .then(options.mode === 'web' ? runWeb : run)
  .then(
    () => app.exit(0),
    (error) => {
      console.error(`Host ${options.mode} failed during ${phase}: ${error.stack ?? error.message}`)
      app.exit(1)
    }
  )
