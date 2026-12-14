'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { once } = require('node:events')
const { renameSync, writeFileSync } = require('node:fs')
const { readFile, writeFile } = require('node:fs/promises')
const { dirname, join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { app, BrowserWindow, dialog, shell } = require('electron')
const fixture = require('./arguments.json')

const transitions = []
let guest
let bar
const startedAt = Date.now()
const diagnosticsPath = join(fixture.root, 'diagnostics.json')
let phase = 'electron-bootstrap'
let renderGone = false
let locale = 'unknown'
let deviceScale = null
let hostFailure = null
let hostViews = null
const waitBudget = 40_000
const editor = '[data-mc="comment-composer"] .tiptap[contenteditable="true"]'
const draft = 'Synthetic comment draft, never submitted.'
const expectedWorkspaceIds = [fixture.workspace.id, fixture.otherWorkspace.id]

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
      deviceScale,
      hostFailure,
      hostViews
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
const logError = console.error
console.error = (...args) => {
  if (args[0] === '[MultiOrca] Multica startup failed:') {
    const message = String(args[1] ?? '')
    const categories = [
      ['staged module not found', /Cannot find module/],
      ['staged file or action denied', /EPERM|EACCES|ERR_ACCESS_DENIED|operation not permitted/i],
      ['invalid runtime configuration', /runtime config|invalid.*URL/i],
      ['native method unavailable', /is not a function|Cannot read properties/],
      ['IPC handler already registered', /second handler|already registered/i]
    ]
    hostFailure = categories.find(([, pattern]) => pattern.test(message))?.[0] ?? 'other'
  }
  logError(...args)
}

function evaluate(contents, fn, ...args) {
  return contents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, false)
}

function renderer(fn, ...args) {
  return evaluate(guest, fn, ...args)
}

function toolbar(fn, ...args) {
  return evaluate(bar, fn, ...args)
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

function clickBar(label, selector) {
  return waitForCondition(label, () =>
    toolbar((selector) => {
      const button = document.querySelector(selector)
      if (!button || button.disabled || !button.getClientRects().length) return false
      button.click()
      return true
    }, selector).catch(() => false)
  )
}

function hostState() {
  return toolbar(() => window.multiOrca.request('state')).catch(() => null)
}

function scopeMatches(connection, { slug }) {
  return connection?.active === 1 && connection.activeWorkspaces?.[0] === slug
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

async function saveCommentDraft() {
  await clickIssueLink(fixture.issue.identifier)
  await waitFor(
    'issue detail comment composer',
    () => !!document.querySelector('[data-testid="comment-composer-shell"]')
  )
  await renderer(() => document.querySelector('[data-testid="comment-composer-shell"]').click())
  await waitFor(
    'comment editor',
    (selector) => !!document.querySelector(selector)?.getClientRects().length,
    editor
  )
  const debuggerClient = guest.debugger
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
}

function currentIssueTab() {
  return renderer((identifier) => {
    const active = document.querySelector('[data-tab-frame][data-active="true"]')
    return active?.innerText.includes(identifier) ? active.dataset.tabId : null
  }, fixture.issue.identifier).catch(() => null)
}

function retainedDraft(label) {
  return waitFor(
    label,
    (selector, text) => document.querySelector(selector)?.textContent?.includes(text),
    editor,
    draft
  )
}

async function checkPersistedPins() {
  checkpoint('read fixture toolbar pin persistence')
  const file = join(fixture.userData, 'Multica', 'workspace-pins.json')
  const pins = JSON.parse(await readFile(file, 'utf8'))
  const digest = (value) => createHash('sha256').update(value).digest('hex')
  const scope = `${digest(fixture.hostConfig.apiUrl)}.${digest(fixture.userId)}`
  assert.deepEqual(pins, { [scope]: expectedWorkspaceIds })
}

async function checkWorkspaceTabs() {
  const starting = await waitForCondition(
    'toolbar receives both authorized Multica workspaces',
    async () => {
      const state = await hostState()
      return (
        state?.workspaces?.status === 'ready' &&
        state.workspaces.activeId === fixture.workspace.id &&
        state
      )
    }
  )
  assert.deepEqual(
    starting.workspaces.items
      .map(({ id, name, slug }) => ({ id, name, slug }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    [fixture.workspace, fixture.otherWorkspace].map(({ id, name, slug }) => ({ id, name, slug }))
  )
  assert.deepEqual(starting.workspaces.pins, [])
  await clickBar('open toolbar workspace picker', '#workspace-menu')
  await waitForCondition('both workspaces rendered in the open toolbar picker', async () => {
    const state = await hostState()
    return (
      state?.picker &&
      toolbar(
        (ids) =>
          ids.every(
            (id) =>
              document.querySelector(`#workspace-list [data-pin="${id}"]`)?.getClientRects().length
          ),
        expectedWorkspaceIds
      )
    )
  })
  for (const [index, id] of expectedWorkspaceIds.entries()) {
    await clickBar(
      `pin workspace ${index + 1} from the toolbar picker`,
      `#workspace-list [data-pin="${id}"]`
    )
    await waitForCondition(
      'pin applied without leaving the picker or changing workspace',
      async () => {
        const state = await hostState()
        const pins = state?.workspaces?.pins
        return (
          state?.picker &&
          state.workspaces.activeId === fixture.workspace.id &&
          pins?.length === index + 1 &&
          expectedWorkspaceIds.slice(0, index + 1).every((item) => pins.includes(item)) &&
          toolbar(
            (id) =>
              document
                .querySelector(`#workspace-list [data-pin="${id}"]`)
                ?.getAttribute('aria-pressed') === 'true',
            id
          )
        )
      }
    )
  }
  await clickBar('close toolbar workspace picker', '#workspace-menu')
  await waitForCondition('workspace picker closed with both pins visible', async () => {
    const state = await hostState()
    return (
      state?.picker === false &&
      toolbar(
        (ids) =>
          ids.every(
            (id) =>
              document
                .querySelector(`#workspace-tabs button[data-workspace="${id}"]`)
                ?.getClientRects().length
          ),
        expectedWorkspaceIds
      )
    )
  })
  await checkPersistedPins()
}

async function selectPinnedWorkspace(target) {
  await clickBar(
    'activate pinned workspace from toolbar',
    `#workspace-tabs button[data-workspace="${target.id}"]`
  )
  await waitForCondition('toolbar reports the selected workspace', async () => {
    const state = await hostState()
    return (
      state?.workspaces?.status === 'ready' &&
      state.workspaces.activeId === target.id &&
      toolbar((id) => {
        const tabs = Array.from(document.querySelectorAll('#workspace-tabs button[data-workspace]'))
        const selected = tabs.filter((tab) => tab.getAttribute('aria-current') === 'true')
        return selected.length === 1 && selected[0].dataset.workspace === id
      }, target.id)
    )
  })
}

async function switchAwayAndReturn() {
  const originalTab = await waitForCondition('record original Multica issue tab', currentIssueTab)
  await waitForCondition('original workspace WebSocket authenticated', async () =>
    scopeMatches(await connectionState(), fixture.workspace)
  )
  await selectPinnedWorkspace(fixture.otherWorkspace)
  await expectText('second workspace issue list rendered', fixture.otherIssue.title)
  assert.equal(
    await renderer((title) => document.body.innerText.includes(title), fixture.issue.title),
    false
  )
  await waitForCondition('second workspace WebSocket authenticated', async () =>
    scopeMatches(await connectionState(), fixture.otherWorkspace)
  )
  await selectPinnedWorkspace(fixture.workspace)
  await waitForCondition(
    'original Multica issue tab restored on switch back',
    async () => (await currentIssueTab()) === originalTab
  )
  await retainedDraft('original comment draft restored on switch back')
  return originalTab
}

async function reloadAndRealtime(originalTab) {
  // A fast composer can finish before a slow runner authenticates the first
  // socket. Prove the original session is connected before intentionally
  // destroying that renderer, so both connections are actually exercised.
  const beforeReload = await waitForCondition('WebSocket authenticated before reload', async () => {
    const state = await connectionState()
    return scopeMatches(state, fixture.workspace) && state
  })
  checkpoint('reload persisted comment draft')
  guest.reload()
  await expectText('issue detail reloaded', fixture.issue.title)
  await retainedDraft('the comment draft restored in the editor after reload')
  assert.equal(await currentIssueTab(), originalTab)
  const afterReload = await waitForCondition(
    'replacement WebSocket authenticated after reload',
    async () => {
      const state = await connectionState()
      return (
        scopeMatches(state, fixture.workspace) &&
        state.authenticated > beforeReload.authenticated &&
        state.closed >= beforeReload.authenticated &&
        state
      )
    }
  )
  checkpoint('reload toolbar to restore workspace pins')
  const toolbarLoaded = once(bar, 'did-finish-load', { signal: AbortSignal.timeout(waitBudget) })
  bar.reload()
  await toolbarLoaded
  await waitForCondition(
    'both workspace pins restored after the toolbar and guest reload',
    async () => {
      const state = await hostState()
      const current = state?.workspaces
      return (
        current?.status === 'ready' &&
        current.activeId === fixture.workspace.id &&
        current.pins?.length === expectedWorkspaceIds.length &&
        expectedWorkspaceIds.every((id) => current.pins.includes(id)) &&
        toolbar(
          (ids) =>
            ids.every(
              (id) =>
                document
                  .querySelector(`#workspace-tabs button[data-workspace="${id}"]`)
                  ?.getClientRects().length
            ),
          expectedWorkspaceIds
        )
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
  await waitForCondition('logout clears the visible toolbar workspace state', async () => {
    const state = await hostState()
    const current = state?.workspaces
    return (
      state?.picker === false &&
      current?.status === 'signedOut' &&
      !current.activeId &&
      current.items?.length === 0 &&
      current.pins?.length === 0 &&
      toolbar(
        () => document.querySelectorAll('#workspace-tabs button[data-workspace]').length === 0
      )
    )
  })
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
  await parent.loadFile(join(fixture.root, 'blank.html'))
  require(join(dirname(fixture.desktop), 'host.cjs')).attach(parent)
  function findView(suffix) {
    return parent.contentView.children
      .map((view) => view.webContents)
      .find((contents) => contents && !contents.isDestroyed() && contents.getURL().endsWith(suffix))
  }
  bar = await waitForCondition('real host toolbar mounted', () => findView('/bar/index.html'))
  bar.on('render-process-gone', () => {
    renderGone = true
  })
  await clickBar('enter Multica using the native toolbar', 'button[data-mode="multica"]')
  guest = await waitForCondition('real host mounted the Multica desktop view', async () => {
    hostViews = parent.contentView.children.length
    const state = await hostState()
    assert.ok(!state?.failed, 'The real host reported a desktop load failure')
    return findView('/desktop/out/renderer/index.html')
  })
  guest.on('render-process-gone', () => {
    renderGone = true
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
  await checkWorkspaceTabs()
  await saveCommentDraft()
  const originalTab = await switchAwayAndReturn()
  const { afterReload, ...realtime } = await reloadAndRealtime(originalTab)
  await waitForCondition('unread badge reaches the actual toolbar', async () => {
    const state = await hostState()
    return (
      state?.count === 1 &&
      toolbar(() => {
        const unread = document.querySelector('#unread')
        return unread && !unread.hidden && unread.textContent === '1'
      })
    )
  })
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
      originalAndSecondWorkspacePinned: true,
      secondIssueListRendered: true,
      originalIssueTabAndDraftRestored: true,
      workspacePinsRestoredAfterToolbarAndGuestReload: true,
      workspacePinsPersistedForFixtureAccount: true,
      toolbarWorkspaceStateClearedOnLogout: true,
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
