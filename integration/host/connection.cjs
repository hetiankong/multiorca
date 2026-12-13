'use strict'
const { app, BrowserWindow, shell } = require('electron')
const { join } = require('node:path')
const fs = require('node:fs')
const { serverConfig } = require('./policy.cjs')
const cloud = {
  apiUrl: 'https://api.multica.ai',
  appUrl: 'https://multica.ai',
  wsUrl: 'wss://api.multica.ai/ws'
}
function atomicJson(file, data) {
  fs.mkdirSync(require('node:path').dirname(file), { recursive: true, mode: 0o700 })
  const temp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(temp, file)
}
function load(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}
function connection() {
  const override = join(app.getPath('userData'), 'Multica', 'server.json')
  const desktop = join(app.getPath('home'), '.multica', 'desktop.json')
  const path = fs.existsSync(override) ? override : desktop
  const raw = load(path, fs.existsSync(path) ? null : cloud)
  const client = path === override && raw?.client === 'web' ? 'web' : 'desktop'
  const source = path === override ? 'personal' : fs.existsSync(desktop) ? 'desktop' : 'cloud'
  try {
    return { path, override, source, client, config: serverConfig(raw) }
  } catch {
    return { path, override, source: 'invalidConfig', config: {} }
  }
}
function save(values) {
  const { override } = connection()
  try {
    if (values === null) fs.rmSync(override, { force: true })
    else
      atomicJson(override, {
        ...serverConfig(values),
        client: values.client === 'web' ? 'web' : 'desktop'
      })
    const { source, config, client } = connection()
    return { ok: true, source, config, client }
  } catch {
    return { ok: false }
  }
}
function login(parent, url, callback) {
  if (process.env.ORCA_BACKGROUND_LAUNCH === '1') return
  const target = new URL(url)
  if (
    target.protocol !== 'https:' &&
    !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
  )
    return
  const win = new BrowserWindow({
    parent,
    width: 650,
    height: 780,
    title: 'Multica',
    show: false,
    webPreferences: {
      partition: 'multiorca-login',
      sandbox: true,
      webSecurity: true,
      nodeIntegration: false,
      contextIsolation: true
    }
  })
  win.webContents.session.setPermissionRequestHandler((_wc, _p, respond) => respond(false))
  function route(event, href) {
    let dest
    try {
      dest = new URL(href)
    } catch {
      event.preventDefault()
      return
    }
    if (dest.protocol === 'multica:' && dest.hostname === 'auth' && dest.pathname === '/callback') {
      event.preventDefault()
      callback(href)
      win.close()
    } else if (dest.protocol !== 'https:' && dest.origin !== target.origin) event.preventDefault()
  }
  win.webContents.on('will-navigate', route)
  win.webContents.on('will-redirect', route)
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('multica://auth/callback')) route({ preventDefault() {} }, url)
    else if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.once('ready-to-show', () => win.show())
  void win.loadURL(url).catch(() => {
    if (!win.isDestroyed()) win.close()
  })
}
module.exports = { connection, save, atomicJson, load, login }
