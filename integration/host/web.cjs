'use strict'
const { WebContentsView, session, shell } = require('electron')
const { createHash } = require('node:crypto')
const { EventEmitter } = require('node:events')
const { endpoint } = require('./policy.cjs')

// Optional web-only deployments do not get a preload, the Desktop session, or local CLI control.
exports.start = async (host, config) => {
  const address = endpoint(config.appUrl)
  const origin = new URL(address).origin
  const key = createHash('sha256').update(origin).digest('hex').slice(0, 20)
  const partition = 'persist:multiorca-web-' + key
  const isolated = session.fromPartition(partition)
  isolated.setPermissionRequestHandler((_wc, _permission, respond) => respond(false))
  const view = new WebContentsView({
    webPreferences: {
      partition,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false
    }
  })
  const webContents = view.webContents
  const guest = Object.assign(new EventEmitter(), { webContents, view })
  const external = (url) => {
    if (process.env.ORCA_BACKGROUND_LAUNCH !== '1' && /^https?:$/.test(new URL(url).protocol))
      void shell.openExternal(url)
  }
  webContents.setWindowOpenHandler(({ url }) => {
    external(url)
    return { action: 'deny' }
  })
  function navigate(event, url) {
    const target = new URL(url)
    if (target.origin === origin && ['https:', 'http:'].includes(target.protocol)) return
    event.preventDefault()
    external(url)
  }
  webContents.on('will-redirect', navigate)
  webContents.on('will-navigate', navigate)
  webContents.on('will-attach-webview', (event) => event.preventDefault())
  webContents.on('before-input-event', (e, input) => host.key(e, input, webContents))
  webContents.on('page-title-updated', (_event, title) => {
    const n = title.match(/^\((\d{1,6})\)/)
    host.badge(n ? Number(n[1]) : 0)
  })
  webContents.on('did-finish-load', () => host.status('web'))
  host.mount(guest)
  void webContents.loadURL(address).catch(() => host.status('error'))
  return { reload: () => webContents.loadURL(address), command: () => host.reveal() }
}
