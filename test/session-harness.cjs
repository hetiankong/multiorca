'use strict'

const assert = require('node:assert/strict')
const { readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { app, BrowserWindow, dialog, shell } = require('electron')
const fixture = require('./arguments.json')

const transitions = []
const badges = []
let guest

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
  const deadline = Date.now() + 14_000
  let result
  do {
    result = await renderer(fn, ...args).catch(() => false)
    if (result) return result
    await delay(100)
  } while (Date.now() < deadline)
  const observation = await renderer(() => ({
    text: document.body.innerText.slice(0, 1800),
    links: Array.from(document.querySelectorAll('a[href]'), (a) => a.getAttribute('href')).slice(
      0,
      25
    ),
    labels: Array.from(document.querySelectorAll('button[aria-label]'), (b) =>
      b.getAttribute('aria-label')
    ).slice(0, 30)
  })).catch(() => null)
  throw new Error(`Timed out waiting for ${label}. Renderer: ${JSON.stringify(observation)}`)
}

async function expectText(text) {
  await waitFor(text, (value) => document.body.innerText.includes(value), text)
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
  await renderer((email) => {
    const input = document.querySelector('form input[type=email]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, email)
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: email }))
  }, fixture.email)
  await renderer(() => document.querySelector('form input[type=email]').form.requestSubmit())
  await waitFor('one-time code entry', () => !!document.querySelector('input[data-input-otp]'))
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
    const trigger = document.querySelector('button[aria-label="Switch workspace"]')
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
  await expectText(fixture.issue.title)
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

  guest.webContents.reload()
  await expectText(fixture.issue.title)
  await waitFor(
    'the comment draft restored in the editor after reload',
    (selector, text) => document.querySelector(selector)?.textContent?.includes(text),
    editor,
    draft
  )
  await waitFor(
    'the mock to signal an authenticated WebSocket',
    async ({ url, token }) => {
      const response = await fetch(url + '/fixture/push', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token }
      })
      return response.ok
    },
    { url: fixture.hostConfig.apiUrl, token: fixture.token }
  )
  await expectText(fixture.updatedTitle)
  return { draftPersistedAfterReload: true, realtimeIssueUpdated: true }
}

async function signOut() {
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
      /^(Sign out|退出登录|登出)$/i.test(node.textContent?.trim() ?? '')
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
  await waitFor(
    'the realtime socket closed while Electron is still running',
    async (url) => {
      const state = await (await fetch(url + '/fixture/connection-state')).json()
      return state.active === 0 && state.closed >= 2
    },
    fixture.hostConfig.apiUrl
  )
  const profileConfig = JSON.parse(await readFile(join(fixture.profileDir, 'config.json'), 'utf8'))
  assert.equal(profileConfig.server_url, fixture.hostConfig.apiUrl)
  assert.ok(
    !Object.hasOwn(profileConfig, 'token'),
    'Logout retained the synthetic daemon credential'
  )
  await assert.rejects(readFile(join(fixture.profileDir, '.desktop-user-id')), { code: 'ENOENT' })
}

async function run() {
  await app.whenReady()
  assert.equal(app.getPath('home'), process.env.HOME)
  assert.equal(app.getPath('userData'), fixture.userData)
  const parent = new BrowserWindow({ show: false, focusable: false, skipTaskbar: true })
  await require(join(fixture.desktop, 'out/main/index.js')).start({
    parent,
    configPath: fixture.configPath,
    mount(window) {
      guest = window
      guest.webContents.on('console-message', (details) => {
        if (/websocket|\bnetworkerror\b/i.test(details.message ?? ''))
          console.error(details.message)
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
  const realtime = await draftAndRealtime()
  const badgeDeadline = Date.now() + 5_000
  while (!badges.includes(1) && Date.now() < badgeDeadline) await delay(100)
  assert.ok(badges.includes(1), `Unread count did not reach the host: ${JSON.stringify(badges)}`)
  await signOut()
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
      hiddenWindow: true
    })
  )
}

run().then(
  () => app.exit(0),
  (error) => {
    console.error(error.stack ?? error)
    app.exit(1)
  }
)
