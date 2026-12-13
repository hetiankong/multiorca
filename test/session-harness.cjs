'use strict'

const assert = require('node:assert/strict')
const { renameSync, writeFileSync } = require('node:fs')
const { readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { app, BrowserWindow, dialog, shell } = require('electron')
const fixture = require('./arguments.json')

const transitions = []
const badges = []
let guest
const startedAt = Date.now()
const diagnosticsPath = join(fixture.root, 'diagnostics.json')
let phase = 'electron-bootstrap'
let renderGone = false
let locale = 'unknown'
let deviceScale = null
const waitBudget = 40_000

function checkpoint(nextPhase, outcome = 'running') {
  phase = nextPhase
  const pending = diagnosticsPath + '.tmp'
  writeFileSync(
    pending,
    JSON.stringify({
      phase,
      outcome,
      elapsedMs: Date.now() - startedAt,
      renderGone,
      locale,
      deviceScale
    }),
    { mode: 0o600 }
  )
  renameSync(pending, diagnosticsPath)
}

checkpoint('electron-bootstrap')

assert.equal(process.env.ORCA_BACKGROUND_LAUNCH, '1')
assert.equal(process.cwd(), fixture.root)
app.setActivationPolicy('accessory')
for (const [name, value] of [
  ['home', process.env.HOME],
  ['userData', fixture.userData],
  ['sessionData', fixture.userData],
  ['temp', process.env.TMPDIR],
  ['downloads', fixture.root]
])
  app.setPath(name, value)
for (const flag of [
  'disable-background-networking',
  'no-proxy-server',
  'use-mock-keychain',
  'disable-component-update'
]) {
  app.commandLine.appendSwitch(flag)
}
app.commandLine.appendSwitch('password-store', 'basic')
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')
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
    throw new Error(`Unexpected shell action: ${name}`)
  }
}
app.on('browser-window-created', (_event, candidate) => {
  for (const name of ['show', 'focus', 'enter-full-screen'])
    candidate.on(name, () => transitions.push(name))
})

function renderer(fn, ...args) {
  return guest.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, false)
}

async function waitFor(label, fn, ...args) {
  return waitForCondition(label, () => renderer(fn, ...args).catch(() => false))
}

async function waitForCondition(label, check) {
  checkpoint(label)
  const deadline = Date.now() + waitBudget
  do {
    const result = await check()
    if (result) return result
    await delay(100)
  } while (Date.now() < deadline)
  const error = new Error('Session step timed out')
  error.code = 'SESSION_STEP_TIMEOUT'
  throw error
}

async function expectText(label, text) {
  await waitFor(label, (value) => document.body.innerText.includes(value), text)
}

async function clickIssueLink(identifier) {
  await waitFor(
    'issue detail navigation',
    (identifier) => {
      const element = Array.from(document.querySelectorAll('a[href]')).find((candidate) =>
        new URL(candidate.href).pathname.endsWith('/issues/' + identifier)
      )
      if (!element) return false
      element.click()
      return true
    },
    identifier
  )
}

async function fillAndSignIn() {
  await waitFor('email login', () => !!document.querySelector('form input[type=email]'))
  assert.equal(await renderer(() => localStorage.getItem('multica_token')), null)
  checkpoint('email-form-submission')
  await renderer((email) => {
    const input = document.querySelector('form input[type=email]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, email)
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: email }))
  }, fixture.email)
  await renderer(() => document.querySelector('form input[type=email]').form.requestSubmit())
  await waitFor('one-time code entry', () => !!document.querySelector('input[data-input-otp]'))
  checkpoint('one-time-code-submission')
  await renderer((code) => {
    const input = document.querySelector('input[data-input-otp]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, code)
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: code }))
  }, fixture.code)
  await waitFor(
    'the synthetic credential stored by the login form',
    (token) => localStorage.getItem('multica_token') === token,
    fixture.token
  )
}

async function loadIssueList() {
  await waitFor('workspace-switcher trigger', () => {
    const trigger = Array.from(document.querySelectorAll('button[aria-label]')).find((button) =>
      /^(Switch workspace|切换工作区|切換工作區)$/i.test(button.getAttribute('aria-label') ?? '')
    )
    if (!trigger) return false
    trigger.click()
    return true
  })
  await waitFor(
    'current workspace name and issue route in the switcher',
    ({ name, slug }) => {
      const item = Array.from(
        document.querySelectorAll('[role="menuitem"][aria-current="page"]')
      ).find(
        (element) =>
          element.textContent?.includes(name) &&
          new URL(element.href).pathname === '/' + slug + '/issues'
      )
      if (!item) return false
      item.click()
      return true
    },
    fixture.workspace
  )
  await expectText('issue list rendered', fixture.issue.title)
}

function connectionState() {
  return renderer(
    async (url) =>
      (
        await fetch(url + '/fixture/connection-state', { signal: AbortSignal.timeout(5_000) })
      ).json(),
    fixture.hostConfig.apiUrl
  ).catch(() => null)
}

async function draftAndRealtime() {
  await clickIssueLink(fixture.issue.identifier)
  await waitFor(
    'issue detail comment composer',
    () => !!document.querySelector('[data-testid="comment-composer-shell"]')
  )
  await renderer(() => document.querySelector('[data-testid="comment-composer-shell"]').click())
  const editor = '[data-mc="comment-composer"] .tiptap[contenteditable="true"]'
  await waitFor(
    'comment editor',
    (selector) => !!document.querySelector(selector)?.getClientRects().length,
    editor
  )
  const draft = 'Synthetic comment draft, never submitted.'
  const debuggerClient = guest.webContents.debugger
  debuggerClient.attach('1.3')
  try {
    for (const type of ['keyDown', 'keyUp']) {
      await debuggerClient.sendCommand('Input.dispatchKeyEvent', {
        type,
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27
      })
    }
    await waitFor(
      'focused comment editor',
      (selector) => {
        const input = document.querySelector(selector)
        input?.focus()
        return !!input && document.activeElement === input
      },
      editor
    )
    await debuggerClient.sendCommand('Input.insertText', { text: draft })
  } finally {
    debuggerClient.detach()
  }
  await waitFor(
    'persisted comment draft',
    (text) =>
      Object.keys(localStorage).some(
        (key) =>
          key.startsWith('multica_comment_drafts:') && localStorage.getItem(key)?.includes(text)
      ),
    draft
  )

  // A fast composer can finish before a slow runner authenticates the first
  // socket. Prove the original session is connected before intentionally
  // destroying that renderer, so both connections are actually exercised.
  const beforeReload = await waitForCondition('WebSocket authenticated before reload', async () => {
    const state = await connectionState()
    return state?.active === 1 && state
  })
  checkpoint('reload persisted comment draft')
  guest.webContents.reload()
  await expectText('issue detail reloaded', fixture.issue.title)
  await waitFor(
    'the comment draft restored in the editor after reload',
    (selector, text) => document.querySelector(selector)?.textContent?.includes(text),
    editor,
    draft
  )
  const afterReload = await waitForCondition(
    'replacement WebSocket authenticated after reload',
    async () => {
      const state = await connectionState()
      return (
        state?.active === 1 &&
        state.authenticated > beforeReload.authenticated &&
        state.closed >= beforeReload.authenticated &&
        state
      )
    }
  )
  await waitFor(
    'the mock to signal an authenticated WebSocket',
    async ({ url, token }) => {
      const response = await fetch(url + '/fixture/push', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token },
        signal: AbortSignal.timeout(5_000)
      })
      return response.ok
    },
    { url: fixture.hostConfig.apiUrl, token: fixture.token }
  )
  await expectText('realtime issue title rendered', fixture.updatedTitle)
  return { afterReload, draftPersistedAfterReload: true, realtimeIssueUpdated: true }
}

async function signOut(afterReload) {
  await waitFor('account menu trigger', () => {
    const trigger = Array.from(document.querySelectorAll('button[aria-label]')).find((button) =>
      /^(Account|账户|账号|帳戶)$/i.test(button.getAttribute('aria-label') ?? '')
    )
    if (!trigger) return false
    trigger.click()
    return true
  })
  await waitFor('account sign-out command', () => {
    const item = Array.from(document.querySelectorAll('[role="menuitem"]')).find((node) =>
      /^(Sign out|退出登录|退出登入|登出)$/i.test(node.textContent?.trim() ?? '')
    )
    if (!item) return false
    item.click()
    return true
  })
  await waitFor(
    'the signed-out login form',
    () =>
      !!document.querySelector('form input[type=email]') &&
      localStorage.getItem('multica_token') === null
  )
  assert.equal(
    await renderer(
      (slug) => localStorage.getItem('multica_comment_drafts:' + slug),
      fixture.workspace.slug
    ),
    null
  )
  await waitForCondition('signed-out WebSocket closed before app exit', async () => {
    const state = await connectionState()
    return state?.active === 0 && state.closed >= afterReload.authenticated
  })
  await waitForCondition('signed-out profile credential and sidecar erased', async () => {
    const config = JSON.parse(await readFile(join(fixture.profileDir, 'config.json'), 'utf8'))
    assert.equal(config.server_url, fixture.hostConfig.apiUrl)
    if (Object.hasOwn(config, 'token')) return false
    try {
      await readFile(join(fixture.profileDir, '.desktop-user-id'))
      return false
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return true
    }
  })
}

async function run() {
  checkpoint('wait for Electron and mount')
  await app.whenReady()
  assert.equal(app.getPath('home'), process.env.HOME)
  assert.equal(app.getPath('userData'), fixture.userData)
  const parent = new BrowserWindow({
    show: false,
    focusable: false,
    skipTaskbar: true,
    width: 1440,
    height: 930,
    useContentSize: true
  })
  await require(join(fixture.desktop, 'out/main/index.js')).start({
    parent,
    configPath: fixture.configPath,
    mount(window) {
      guest = window
      guest.webContents.on('render-process-gone', () => {
        renderGone = true
      })
      window.view.setBounds({ x: 0, y: 0, width: 1440, height: 930 })
      parent.contentView.addChildView(window.view)
    },
    reveal() {},
    hide() {},
    key() {},
    status() {},
    badge(count) {
      badges.push(count)
    },
    login() {
      throw new Error('Unexpected external login')
    }
  })
  const rendererConfig = await waitFor(
    'the staged renderer preload',
    () => window.desktopAPI?.runtimeConfig
  )
  assert.deepEqual(rendererConfig, { ok: true, config: fixture.hostConfig })
  const surface = await waitFor('login renderer locale and scale', () => {
    if (!document.querySelector('form input[type=email]')) return false
    return {
      locale: ['en', 'zh-Hans', 'zh-Hant'].includes(document.documentElement.lang)
        ? document.documentElement.lang
        : 'other',
      deviceScale: devicePixelRatio
    }
  })
  locale = surface.locale
  deviceScale = surface.deviceScale
  if (fixture.ciRepro) {
    assert.equal(locale, 'en')
    assert.equal(deviceScale, 1)
  }
  checkpoint('excluded loopback still blocked')
  assert.equal(
    await renderer(
      (port) =>
        fetch(`http://127.0.0.1:${port}/negative-control`, {
          signal: AbortSignal.timeout(1800)
        }).then(
          () => false,
          () => true
        ),
      fixture.deniedPort
    ),
    true
  )
  await fillAndSignIn()
  await loadIssueList()
  const { afterReload, ...realtime } = await draftAndRealtime()
  await waitForCondition('unread badge received', () => badges.includes(1))
  await signOut(afterReload)
  checkpoint('hidden native window and no activation')
  assert.deepEqual(
    BrowserWindow.getAllWindows().map((win) => [win.isVisible(), win.isFocused()]),
    [[false, false]]
  )
  assert.deepEqual(transitions, [])
  await writeFile(
    join(fixture.root, 'result.json'),
    JSON.stringify({
      signedInViaEmailForm: true,
      workspaceRendered: true,
      issueListRendered: true,
      ...realtime,
      unreadBadgeReceived: true,
      signedOutViaAccountMenu: true,
      websocketClosedBeforeAppExit: true,
      logoutPurgedDraftAndDaemonCredential: true,
      hiddenWindow: true,
      locale,
      deviceScale
    })
  )
}

run().then(
  () => {
    checkpoint('completed', 'passed')
    app.exit(0)
  },
  (error) => {
    checkpoint(
      phase,
      error.code === 'SESSION_STEP_TIMEOUT'
        ? 'timeout'
        : error.code === 'ERR_ASSERTION'
          ? 'assertion-failed'
          : 'exception'
    )
    app.exit(1)
  }
)
