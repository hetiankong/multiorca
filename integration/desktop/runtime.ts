// Bundled into Multica's main process entry. Only MultiOrca owns the Electron app.
import * as native from 'electron'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { mkdirSync } from 'node:fs'
export {
  Menu,
  MenuItem,
  nativeImage,
  nativeTheme,
  Notification,
  screen,
  shell,
  net,
  utilityProcess
} from 'electron'

let host
let config
let partition
const windows = new Map()
const handlers = []
const background = process.env.ORCA_BACKGROUND_LAUNCH === '1'
const desktopRoot = join(__dirname, '../..')
const entry = join(desktopRoot, 'out/renderer/index.html')

export function connect(shell, result) {
  host = shell
  config = result.ok ? result.config : null
  const key = createHash('sha256')
    .update(config?.apiUrl || 'invalid')
    .digest('hex')
    .slice(0, 20)
  partition = 'persist:multiorca-multica-' + key
  const session = native.session.fromPartition(partition)
  session.setPermissionRequestHandler((contents, permission, respond, details) => {
    respond(
      permission === 'media' &&
        trusted(contents) &&
        details.isMainFrame &&
        Array.isArray(details.mediaTypes) &&
        details.mediaTypes.every((type) => type === 'audio')
    )
  })
  const origins = new Set(
    [config?.apiUrl, config?.appUrl].filter(Boolean).map((value) => new URL(value).origin)
  )
  // Never relax another app's CORS policy. Only the selected backend can reply to this file origin.
  session.webRequest.onHeadersReceived({ urls: ['http://*/*', 'https://*/*'] }, (details, done) => {
    const headers = details.responseHeaders ?? {}
    if (origins.has(new URL(details.url).origin)) {
      for (const name of Object.keys(headers)) {
        if (/^access-control-allow-(origin|headers|methods|credentials)$/i.test(name))
          delete headers[name]
      }
      headers['Access-Control-Allow-Origin'] = ['null']
      headers['Access-Control-Allow-Credentials'] = ['true']
      headers['Access-Control-Allow-Methods'] = ['GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD']
      headers['Access-Control-Allow-Headers'] = [
        '*, Authorization, Content-Type, X-Client-OS, X-Client-Version, X-Client-Platform, X-Workspace-Id, X-Request-ID, Accept-Language'
      ]
    }
    done({ responseHeaders: headers })
  })
}

export const app = new Proxy(native.app, {
  get(target, key) {
    if (key === 'getAppPath') return () => desktopRoot
    if (key === 'getPath')
      return (name) => {
        if (name !== 'userData') return target.getPath(name)
        const directory = join(target.getPath(name), 'Multica')
        mkdirSync(directory, { recursive: true, mode: 0o700 })
        return directory
      }
    const value = Reflect.get(target, key, target)
    return typeof value === 'function' ? value.bind(target) : value
  }
})

function trusted(wc) {
  if (!wc || wc.isDestroyed() || !windows.has(wc)) return false
  try {
    return fileURLToPath(wc.mainFrame.url) === entry
  } catch {
    return false
  }
}

function route(wc, kind, channel, callback) {
  wc.ipc[kind]('multiorca:' + channel, (event, ...args) => {
    if (!trusted(wc) || event.sender !== wc || event.senderFrame !== wc.mainFrame) {
      if (kind === 'handle') throw new Error('Unexpected Multica sender')
      event.returnValue = null
      return
    }
    if (channel === 'daemon:set-target-api-url' && (!config || args[0] !== config.apiUrl))
      throw new Error('Select the configured API endpoint')
    return callback(event, ...args)
  })
}
function register(kind, channel, listener) {
  handlers.push([kind, channel, listener])
  for (const wc of windows.keys()) route(wc, kind, channel, listener)
}
export const ipcMain = {
  on: (name, fn) => register('on', name, fn),
  handle: (name, fn) => register('handle', name, fn)
}

export const dialog = new Proxy(native.dialog, {
  get(target, key) {
    const fn = target[key]
    return (...args) => {
      if (args[0] instanceof EmbeddedWindow) args[0] = args[0].parent
      return fn.apply(target, args)
    }
  }
})

class EmbeddedWindow extends EventEmitter {
  constructor(prefs) {
    super()
    this.parent = host.parent
    this.view = new native.WebContentsView({ webPreferences: prefs })
    this.webContents = this.view.webContents
    // Only the embedded main window can populate the host's switcher.
    route(this.webContents, 'on', 'workspaces:report', (_event, snapshot) => {
      if (config && !this.parent.isDestroyed()) host.workspaces?.(snapshot, config.apiUrl)
    })
    this.id = -this.webContents.id
    const subscriptions = []
    for (const name of [
      'move',
      'resize',
      'minimize',
      'restore',
      'enter-full-screen',
      'leave-full-screen',
      'swipe',
      'show',
      'hide',
      'focus',
      'blur'
    ]) {
      const relay = (...args) => {
        if (this.view.getVisible() || name === 'hide') this.emit(name, ...args)
      }
      this.parent.on(name, relay)
      subscriptions.push(() => this.parent.removeListener(name, relay))
    }
    this.webContents.on('focus', () => this.emit('focus'))
    this.webContents.on('blur', () => this.emit('blur'))
    this.webContents.once('destroyed', () => {
      subscriptions.forEach((fn) => fn())
      this.emit('closed')
      this.removeAllListeners()
    })
    host.mount(this)
  }
  loadFile(file) {
    return this.webContents.loadFile(file)
  }
  isDestroyed() {
    return this.webContents.isDestroyed() || this.parent.isDestroyed()
  }
  isVisible() {
    return this.view.getVisible() && this.parent.isVisible()
  }
  isFocused() {
    return this.isVisible() && this.webContents.isFocused()
  }
  isFullScreen() {
    return this.parent.isFullScreen()
  }
  isMaximized() {
    return this.parent.isMaximized()
  }
  isMinimized() {
    return this.parent.isMinimized()
  }
  getNormalBounds() {
    return this.parent.getNormalBounds()
  }
  getBounds() {
    return this.parent.getBounds()
  }
  setBackgroundColor(c) {
    this.view.setBackgroundColor(c)
  }
  setWindowButtonVisibility() {} // The host owns the macOS traffic lights.
  restore() {
    if (!background) this.parent.restore()
  }
  show() {
    host.reveal()
  }
  focus() {
    host.reveal()
  }
  hide() {
    host.hide()
  }
  close() {
    host.hide()
  }
}

export class BrowserWindow {
  constructor(options) {
    const prefs = {
      ...options.webPreferences,
      partition,
      sandbox: true,
      webSecurity: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      backgroundThrottling: false
    }
    const primary = ![...windows.values()].some((w) => w instanceof EmbeddedWindow)
    const window = primary
      ? new EmbeddedWindow(prefs)
      : new native.BrowserWindow({ ...options, show: false, webPreferences: prefs })
    const wc = window.webContents
    windows.set(wc, window)
    wc.once('destroyed', () => windows.delete(wc))
    wc.on('will-redirect', (event) => event.preventDefault())
    wc.on('will-attach-webview', (event) => event.preventDefault())
    wc.on('before-input-event', (event, input) => host.key(event, input, wc))
    for (const handler of handlers) route(wc, ...handler)
    return window
  }
  static fromWebContents(wc) {
    return windows.get(wc) || null
  }
  static getAllWindows() {
    return [...windows.values()]
  }
  static getFocusedWindow() {
    return this.getAllWindows().find((w) => w.isFocused()) || null
  }
}

export function updateBadge(count) {
  host.badge(count)
}
export function updateStatus(status) {
  host.status(status.state)
}
export function setupUpdateInfo() {
  const external = { ok: false, reason: 'unavailable', error: 'Updates are managed by MultiOrca' }
  ipcMain.handle('updater:get-download-state', () => ({ status: 'idle' }))
  ipcMain.handle('updater:get-preferences', () => ({ automaticUpdates: false }))
  ipcMain.handle('updater:set-automatic-updates', () => ({ automaticUpdates: false }))
  for (const key of ['download', 'install', 'check'])
    ipcMain.handle('updater:' + key, () => external)
}
