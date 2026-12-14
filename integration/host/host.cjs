'use strict'
const { app, WebContentsView, shell } = require('electron')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { modes, layout, shortcut, safeState } = require('./policy.cjs')
const { connection, save, load, atomicJson, login } = require('./connection.cjs')
const { WorkspacePins } = require('./workspaces.cjs')
const versions = require('./versions.json')
const background = process.env.ORCA_BACKGROUND_LAUNCH === '1'
const barEntry = join(__dirname, 'bar/index.html')
const barURL = pathToFileURL(barEntry).href
let current, desktop, pending
const { deepLink } = require('./policy.cjs')
const { compare } = require('./releases.cjs')
exports.route = (url) => {
  const action = deepLink(url)
  if (!action) return false
  if (current && !current.win.isDestroyed()) current.open(action)
  else pending = action
  return true
}
function updates() {
  if (!background) void shell.openExternal('https://github.com/hetiankong/multiorca/releases')
}
const hooks = {
  get parent() {
    return current.win
  },
  get tray() {
    return Boolean(current?.state.tray)
  },
  updates,
  get configPath() {
    return current.configPath
  },
  mount: (window) => current.mount(window),
  reveal: () => current?.reveal(),
  hide: () => current?.change('orca'),
  key: (e, input, wc) => current?.key(e, input, wc),
  badge: (count) => current?.report({ count }),
  workspaces: (snapshot, apiUrl) => current?.workspaces(snapshot, apiUrl),
  status: (status) => current?.report({ status }),
  login: (url, callback) => login(current.win, url, callback)
}
function startDesktop() {
  if (!desktop) {
    desktop = require('./desktop/out/main/index.js').start(hooks)
  } else {
    return desktop.then((controller) => {
      controller.reopen()
      return controller
    })
  }
  return desktop
}
class Host {
  constructor(win, orcaPid) {
    this.win = win
    this.orcaPid = orcaPid
    this.file = join(app.getPath('userData'), 'multiorca.json')
    const conn = connection()
    this.configPath = conn.path
    this.client = conn.client || 'desktop'
    this.config = conn.config
    const raw = load(this.file, {})
    const pinsFile = join(app.getPath('userData'), 'Multica', 'workspace-pins.json')
    this.pins = new WorkspacePins(conn.config.apiUrl, load(pinsFile, {}), (data) =>
      atomicJson(pinsFile, data)
    )
    this.state = {
      ...safeState(raw),
      tray: raw?.tray === true,
      client: this.client,
      orcaPid: null,
      panel: false,
      picker: false,
      workspaces: this.pins.view,
      count: 0,
      status: 'ready',
      failed: false,
      versions: 'Orca ' + versions.orca.tag + '   ·   Multica ' + versions.multica.tag,
      zh: (app.getPreferredSystemLanguages()[0] || app.getLocale()).startsWith('zh'),
      source: conn.source,
      config: conn.config
    }
    this.bar = new WebContentsView({
      webPreferences: {
        preload: join(__dirname, 'bar/preload.cjs'),
        partition: 'multiorca-bar',
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false
      }
    })
    this.bar.setBackgroundColor('#00000000')
    this.win.contentView.addChildView(this.bar)
    const ui = this.bar.webContents
    ui.setWindowOpenHandler(() => ({ action: 'deny' }))
    ui.on('will-navigate', (e) => e.preventDefault())
    ui.on('will-redirect', (e) => e.preventDefault())
    ui.ipc.handle('multiorca:bar', (e, action, value) => {
      if (e.sender !== ui || e.senderFrame !== ui.mainFrame || e.senderFrame.url !== barURL)
        throw new Error('Unexpected toolbar sender')
      return this.request(action, value)
    })
    for (const wc of [ui, win.webContents])
      wc.on('before-input-event', (e, input) => this.key(e, input, wc))
    win.on('resize', () => this.resize())
    win.on('enter-full-screen', () => this.resize())
    win.on('leave-full-screen', () => this.resize())
    win.webContents.on('did-finish-load', () => {
      this.cssKey = null
      this.resize()
    })
    win.webContents.on('zoom-changed', () => setImmediate(() => this.resize()))
    win.once('closed', () => {
      if (current === this) current = null
      clearTimeout(this.persistTimer)
      for (const wc of [ui, this.guest?.webContents]) if (wc && !wc.isDestroyed()) wc.close()
    })
    const refresh = () => {
      const pid = this.orcaPid?.() ?? null
      if (this.state.orcaPid !== pid) this.report({ orcaPid: pid })
    }
    this.timer = setInterval(refresh, 4000)
    win.once('closed', () => clearInterval(this.timer))
    refresh()
    this.resize()
    void ui.loadFile(barEntry)
  }
  key(e, input, wc) {
    const next = shortcut(input, this.state.mode)
    if (next) {
      e.preventDefault()
      this.change(next)
      return
    }
    if (
      this.client === 'web' &&
      wc === this.guest?.webContents &&
      input.type === 'keyDown' &&
      input.meta &&
      !input.control &&
      !input.alt
    ) {
      if (['+', '=', '-', '0'].includes(input.key)) {
        e.preventDefault()
        wc.setZoomLevel(
          input.key === '0'
            ? 0
            : Math.max(-2, Math.min(4, wc.getZoomLevel() + (input.key === '-' ? -0.5 : 0.5)))
        )
      }
    }
  }
  mount(window) {
    this.guest = window
    const view = window.view
    this.win.contentView.addChildView(view, 0)
    const wc = window.webContents
    let navigationFailed = false
    wc.on('did-start-navigation', (_event, _url, inPlace, main) => {
      if (main && !inPlace) {
        navigationFailed = false
        if (this.client === 'desktop')
          this.workspaces({ status: this.config.apiUrl ? 'loading' : 'unavailable' })
      }
    })
    wc.on('did-finish-load', () => {
      // Chromium finishes its own error page after did-fail-load, too.
      if (!navigationFailed) {
        this.report({ failed: false })
        this.resize()
      }
    })
    wc.on('did-fail-load', (_e, code, _reason, _url, main) => {
      if (main && code !== -3) {
        navigationFailed = true
        this.fail()
      }
    })
    wc.on('render-process-gone', () => this.fail())
    this.resize()
  }
  report(patch) {
    Object.assign(this.state, patch)
    if (!this.win.isDestroyed() && !this.bar.webContents.isDestroyed())
      this.bar.webContents.send('multiorca:state', this.state)
  }
  workspaces(snapshot, apiUrl) {
    if (this.client !== 'desktop') return
    const workspaces = this.pins.receive(snapshot, apiUrl)
    this.report(workspaces.status === 'ready' ? { workspaces } : { workspaces, count: 0 })
  }
  selectWorkspace(id) {
    const target = this.pins.target(id)
    const wc = this.guest?.webContents
    if (this.client !== 'desktop' || !target || !wc || wc.isDestroyed()) return
    if (this.state.mode === 'orca') this.change('multica')
    else {
      this.report({ picker: false, panel: false })
      this.resize()
      if (!background) wc.focus()
    }
    wc.send('multiorca:workspaces:select', target)
  }
  fail(error) {
    if (error) console.error('[MultiOrca] Multica startup failed:', error.message)
    this.workspaces({ status: 'unavailable' })
    this.report({ failed: true })
    this.resize()
  }
  open({ mode, command }) {
    this.change(mode)
    if (command && this.client === 'desktop')
      void this.ensure().then((controller) => controller?.command(command))
  }
  reveal() {
    if (this.state.mode === 'orca') this.change('multica')
    if (!background && !this.win.isDestroyed()) {
      if (this.win.isMinimized()) this.win.restore()
      this.win.show()
      this.win.focus()
      this.guest?.webContents.focus()
    }
  }
  persist() {
    clearTimeout(this.persistTimer)
    this.persistTimer = setTimeout(
      () => atomicJson(this.file, { ...safeState(this.state), tray: this.state.tray }),
      140
    )
  }
  async ensure() {
    if (!this.loading)
      this.loading = Promise.resolve()
        .then(() => {
          if (this.client === 'web') return require('./web.cjs').start(hooks, this.config)
          return startDesktop()
        })
        .catch((error) => {
          this.fail(error)
          return null
        })
    return this.loading
  }
  change(mode) {
    if (!modes.includes(mode)) return
    this.report({ mode, panel: false, picker: false })
    this.resize()
    this.persist()
    if (mode !== 'orca') void this.ensure().then(() => this.focus())
    else this.focus()
  }
  focus() {
    if (background || this.win.isDestroyed()) return
    const wc =
      this.state.panel || this.state.picker
        ? this.bar.webContents
        : this.state.mode === 'multica'
          ? this.guest?.webContents
          : this.win.webContents
    if (wc && !wc.isDestroyed()) wc.focus()
  }
  resize() {
    if (this.win.isDestroyed()) return
    const [width, height] = this.win.getContentSize()
    const { mode, ratio, failed, panel, picker } = this.state
    const { top, left, guest } = layout(width, height, mode, ratio)
    this.bar.setBounds({
      x: 0,
      y: 0,
      width,
      height: panel || picker || (failed && mode !== 'orca') ? height : top
    })
    if (this.guest && !this.guest.webContents.isDestroyed()) {
      const view = this.guest.view
      const wasVisible = view.getVisible()
      if (mode !== 'orca') view.setBounds(guest)
      view.setVisible(mode !== 'orca')
      if (wasVisible !== view.getVisible()) this.guest.emit(view.getVisible() ? 'show' : 'hide')
    }
    const wc = this.win.webContents
    if (wc.isDestroyed() || !wc.getURL()) return
    const zoom = wc.getZoomFactor()
    const key = [top, width, left, zoom].join(':')
    if (this.cssKey === key) return
    this.cssKey = key
    const css =
      'html.native-shell body{position:fixed!important;inset:' +
      top / zoom +
      'px ' +
      (mode === 'split' ? width - left : 0) / zoom +
      'px 0 0!important;width:auto!important;height:auto!important;overflow:hidden!important;contain:layout paint!important}' +
      'html.native-shell #root,html.native-shell .app-layout{height:100%!important;width:100%!important}'
    const prev = this.style
    this.style = wc.insertCSS(css, { cssOrigin: 'user' }).catch(() => null)
    if (prev)
      this.style.then(async () => {
        const id = await prev
        if (id && !wc.isDestroyed()) await wc.removeInsertedCSS(id).catch(() => {})
      })
  }
  async request(action, value) {
    switch (action) {
      case 'state':
        return this.state
      case 'mode':
        return this.change(value)
      case 'workspace-menu':
        if (this.client !== 'desktop') return
        this.report({ picker: !this.state.picker, panel: false })
        this.resize()
        this.focus()
        if (this.state.picker) void this.ensure()
        return
      case 'pin-workspace':
        if (this.client !== 'desktop') return false
        try {
          if (!this.pins.toggle(value)) return false
          this.report({ workspaces: this.pins.view })
          return true
        } catch {
          return false
        }
      case 'select-workspace':
        return this.selectWorkspace(value)
      case 'ratio':
        if (typeof value === 'number' && value >= 0.28 && value <= 0.72) {
          this.report({ ratio: value })
          this.resize()
          this.persist()
        }
        return
      case 'close':
      case 'prefs':
        this.report({ panel: action === 'prefs' && !this.state.panel, picker: false })
        this.resize()
        this.focus()
        return
      case 'check':
        if (!this.state.panel || background) return []
        return compare(versions)
      case 'project':
        return updates()
      case 'tray':
        if (this.state.panel && typeof value === 'boolean') {
          this.report({ tray: value })
          this.persist()
          if (this.loading) (await this.loading)?.setTray?.(value)
        }
        return
      case 'save':
        if (!this.state.panel) throw new Error('Settings are closed')
        const response = save(value)
        if (response.ok) this.report({ source: response.source, config: response.config })
        return response
      case 'manage':
        if (this.client === 'web') return this.request('prefs')
        this.change('multica')
        ;(await this.ensure())?.command('open-daemon-panel')
        return
      case 'reload':
      case 'retry':
        this.change('multica')
        const controller = await this.ensure()
        if (controller?.reload) void controller.reload().catch(() => this.fail())
        else if (this.guest && !this.guest.webContents.isDestroyed()) {
          const wc = this.guest.webContents
          if (this.state.failed)
            void wc
              .loadFile(join(__dirname, 'desktop/out/renderer/index.html'))
              .catch((e) => this.fail(e))
          else wc.reload()
        } else if (!controller) this.fail()
        return
    }
  }
}
exports.attach = (win, orcaPid) => {
  if (current && !current.win.isDestroyed()) return
  current = new Host(win, orcaPid)
  if (pending) {
    const opening = pending
    pending = null
    current.open(opening)
  } else if (current.state.mode !== 'orca') current.change(current.state.mode)
  else if (current.client === 'desktop' && (current.state.tray || current.pins.warmStart))
    void current.ensure()
}
