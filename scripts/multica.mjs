import { readFileSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { lock, path, desktop } from './lib.mjs'
import { once, patch, span } from './patch.mjs'

const prefix = 'apps/desktop/src/'
const scoped = (s) => once(s, 'from "electron";', 'from "./multiorca-runtime";')
const background = 'process.env.ORCA_BACKGROUND_LAUNCH === "1"'

function block(s, start, end) {
  const a = s.indexOf(start),
    b = s.indexOf(end, a + start.length)
  if (a < 0 || b <= a) throw new Error('Missing upstream tray block: ' + start)
  return s.slice(a, b)
}

function main(source) {
  const tray = [
    block(source, '    const openTaskFromTray =', '    // Register first so the update quit gate'),
    '    const handleCheckForUpdates = () => host.updates();',
    '    const handleInstallUpdate = handleCheckForUpdates;',
    block(source, '    const focusAndDispatchAppMenuCommand =', '    setupLocalDirectory(')
  ].join('\n')
  let s = scoped(source)
  s = once(
    s,
    '  autoUpdater as nativeAutoUpdater,',
    '  connect, updateBadge, updateStatus, setupUpdateInfo,'
  )
  s = once(
    s,
    'import { electronApp, optimizer, is } from "@electron-toolkit/utils";',
    'const is = { dev: false };'
  )
  s = once(s, 'import fixPath from "fix-path";', '')
  s = once(s, 'import { createElectronBusyInstallPrompt, setupAutoUpdater } from "./updater";', '')
  s = span(s, '// macOS/Linux GUI launches', 'const PROTOCOL = "multica";', '')
  s = once(
    s,
    '  daemonTrayController?.setUnreadInboxCount(count);',
    '  updateBadge(count);\n  daemonTrayController?.setUnreadInboxCount(count);'
  )
  s = once(
    s,
    '  if (window.isMinimized()) window.restore();',
    '  if (' + background + ') return;\n  if (window.isMinimized()) window.restore();'
  )
  s = once(s, '    window.show();', '    if (!(' + background + ')) window.show();')
  s = once(s, '() => window.show());', '() => { if (!(' + background + ')) window.show(); });')
  s = span(
    s,
    '// --- Dev / production isolation',
    '    // IPC: open URL in default browser',
    [
      'export async function start(host) {',
      '  const viteEnv = {};',
      '  runtimeConfigResult = await loadRuntimeConfig({isDev:false,env:{},configPath:host.configPath});',
      '  connect(host,runtimeConfigResult);',
      '  setupUpdateInfo();',
      ''
    ].join('\n')
  )
  s = once(s, '    nativeTheme.themeSource = currentThemeMode;', '')
  s = span(s, '      if (nativeTheme.themeSource !== mode)', '      syncWindowChromeTheme();', '')
  s = once(
    s,
    'if (!payload || !Notification.isSupported()) return;',
    'if (' + background + ' || !payload || !Notification.isSupported()) return;'
  )
  s = once(s, '      void openExternalSafely(url);', '      await host.login(url,handleDeepLink);')
  s = once(
    s,
    'ipcMain.handle("auth:start-browser-login", () => {',
    'ipcMain.handle("auth:start-browser-login", async () => {'
  )
  s = span(
    s,
    '    desktopInitialized = true;',
    '    const daemonController = setupDaemonManager(',
    '    desktopInitialized = true;\n'
  )
  s = once(
    s,
    '          daemonTrayController?.setStatus(status);',
    '          updateStatus(status);\n          daemonTrayController?.setStatus(status);'
  )
  s =
    s.slice(0, s.indexOf('    const handleCheckForUpdates = () => {')) +
    [
      '  const setTray = (enabled) => {',
      '    if (process.env.ORCA_BACKGROUND_LAUNCH === "1") return;',
      '    if (!enabled) { daemonTrayController?.destroy(); daemonTrayController=null; return; }',
      '    if (daemonTrayController) return;',
      tray,
      '  };',
      '  setTray(host.tray);',
      '  app.on("will-quit",()=>setTray(false));',
      '  setupLocalDirectory(() => mainWindows.mostRecent());',
      '  setupThemeFolder();',
      '  setupVoiceInput();',
      '  app.on("before-quit", (event) => { if(!event.defaultPrevented) freezeWindowSession() });',
      '  createMainWindow(loadWindowSession(windowStateFile())[0]);',
      '  return { handleDeepLink, daemonController, setTray, reopen:ensureMainWindow,',
      '    command: (command) => dispatchToMainRenderer(APP_MENU_COMMAND_CHANNEL, command),',
      '    settings: () => dispatchToMainRenderer("settings:open",null) };',
      '}',
      ''
    ].join('\n')
  if (!s.includes('const daemonController = setupDaemonManager('))
    throw new Error('Daemon entry changed')
  return s
}

function preload(source) {
  const preamble = readFileSync(path('integration/desktop/preload.ts'), 'utf8')
  let s = span(
    source,
    'import { contextBridge, ipcRenderer }',
    'import type { RuntimeConfigResult }',
    preamble + '\n'
  )
  s = once(s, '  contextBridge.exposeInMainWorld("electron", electronAPI);', '')
  return once(
    s,
    '  window.electron = electronAPI;',
    '  throw new Error("MultiOrca requires contextIsolation");'
  )
}

export function integrateMultica() {
  const edits = {
    'main/index.ts': main,
    'main/voice/index.ts': (s) => once(s, 'from "electron";', 'from "../multiorca-runtime";'),
    'main/local-directory.ts': scoped,
    'main/theme-folder.ts': scoped,
    'main/dev-toolbar-toggle.ts': scoped,
    'main/daemon-manager.ts': (s) => {
      s = once(
        once(scoped(s), '"desktop_prefs.json"', '"multiorca_prefs.json"'),
        '  autoStart: true,',
        '  autoStart: false,'
      )
      return span(
        s,
        '    const managed = managedCliPath();',
        '    cachedCliBinary = null;',
        '    // Only run the checksum-pinned bundled CLI.\n'
      )
    },
    'main/daemon-profile.ts': (s) =>
      once(
        once(s, 'return `desktop-${host}`;', 'return `multiorca-${host}`;'),
        'return "desktop";',
        'throw new Error("Invalid MultiOrca profile URL");'
      ),
    'main/app-version.ts': () =>
      'export function getAppVersion() { return ' +
      JSON.stringify(lock.multica.tag.slice(1)) +
      ' }\n',
    'preload/index.ts': preload,
    'renderer/src/platform/workspace-window-bridge.tsx': (s) => {
      const anchor = 'const activeWorkspaceSlug = useTabStore((s) => s.activeWorkspaceSlug);'
      return (
        'import { useMultiOrcaWorkspaces } from "./multiorca-workspaces";\n' +
        once(
          once(
            s,
            'const { workspaces } = useWorkspaceList(',
            'const { workspaces, ready, unavailable } = useWorkspaceList('
          ),
          anchor,
          anchor +
            '\n  useMultiOrcaWorkspaces(workspaces, ready, unavailable, activeWorkspaceSlug);'
        )
      )
    }
  }
  patch('multica', Object.fromEntries(Object.entries(edits).map(([f, edit]) => [prefix + f, edit])))
  copyFileSync(
    path('integration/desktop/runtime.ts'),
    join(desktop, 'src/main/multiorca-runtime.ts')
  )
  copyFileSync(
    path('integration/desktop/workspaces.ts'),
    join(desktop, 'src/renderer/src/platform/multiorca-workspaces.ts')
  )
}
