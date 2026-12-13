import { copyFileSync } from 'node:fs'
import { lock, path } from './lib.mjs'
import { once, patch } from './patch.mjs'

const id = 'io.github.multiorca'
const armOnly = (source) =>
  once(source, "['arm64-apple-macosx', 'x86_64-apple-macosx']", "['arm64-apple-macosx']")
const native = 'config/scripts/native-build/macos/'

export function integrateOrca() {
  patch('orca', {
    'config/scripts/build-identity/build-source-commit.mjs': (s) =>
      once(
        s,
        "execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()",
        JSON.stringify(lock.orca.commit)
      ),
    [native + 'build-computer-macos.mjs']: armOnly,
    [native + 'build-notification-status-macos.mjs']: (s) =>
      once(armOnly(s), 'com.stablyai.orca', id),
    [native + 'build-menu-bar-macos.mjs']: (s) =>
      once(s, 'com.stablyai.orca.menu-bar', id + '.menu-bar'),
    'src/renderer/src/app-shell/chrome/use-app-chrome-layout.ts': (s) =>
      "import { useMultiOrcaSplitLayout } from './use-split-layout'\n" +
      once(
        s,
        'export function useAppChromeLayout() {',
        'export function useAppChromeLayout() {\n  useMultiOrcaSplitLayout()'
      ),
    [native + 'swift-cli-helper-macos.mjs']: armOnly,
    'src/shared/remote-runtime/orcad-distribution/local-build-compatibility-contract.ts': (s) =>
      once(s, 'com.stablyai.orca', id),
    'src/shared/remote-runtime/orcad-distribution/local-build-compatibility-contract.json': (s) =>
      once(s, 'com.stablyai.orca', id),
    'src/main/daemon/executable-host/macos/macos-daemon-job-label.ts': (s) =>
      once(s, 'com.stablyai.orca.terminal.', id + '.terminal.'),
    'src/shared/remote-runtime/serve-supervisor/serve-bundle-coordination.ts': (s) =>
      once(
        once(s, 'com.stablyai.orca.serve', id + '.serve'),
        "'Application Support', 'orca'",
        "'Application Support', 'MultiOrca'"
      ),
    'src/cli/runtime/profile/metadata.ts': (s) =>
      once(s, "'Application Support', 'orca'", "'Application Support', 'MultiOrca'"),
    'resources/darwin/bin/orca': (s) =>
      once(s, 'ELECTRON="$CONTENTS/MacOS/Orca"', 'ELECTRON="$CONTENTS/MacOS/MultiOrca"'),
    'src/main/index.ts': (s) =>
      "import { join as multiPath } from 'node:path'\n" +
      once(
        s,
        "  app.on('open-url', (event, url) => {",
        [
          "  app.on('open-url', (event, url) => {",
          "    if (url.startsWith('multiorca://')) {",
          '      const base = app.isPackaged ? process.resourcesPath : app.getAppPath()',
          "      if (require(multiPath(base, 'multiorca', 'host.cjs')).route(url)) {",
          '        event.preventDefault()',
          '        requestDesktopActivation()',
          '      }',
          '      return',
          '    }'
        ].join('\n')
      ),
    'src/main/window/createMainWindow.ts': (s) =>
      "import { join as integrationPath } from 'node:path'\nimport { getKnownLocalDaemonPid } from '../memory/local-daemon-pid'\n" +
      once(
        s,
        '  if (!opts?.deferLoad) {',
        [
          "  if (process.platform === 'darwin') {",
          '    const dir = app.isPackaged ? process.resourcesPath : app.getAppPath()',
          "    const integration = require(integrationPath(dir, 'multiorca', 'host.cjs'))",
          '    integration.attach(mainWindow, getKnownLocalDaemonPid)',
          '  }',
          '  if (!opts?.deferLoad) {'
        ].join('\n')
      ),
    'src/main/startup/profile-startup/dev-instance-identity.ts': (s) =>
      once(
        once(s, "const BASE_APP_NAME = 'Orca'", "const BASE_APP_NAME = 'MultiOrca'"),
        "const BASE_APP_USER_MODEL_ID = 'com.stablyai.orca'",
        "const BASE_APP_USER_MODEL_ID = '" + id + "'"
      ),
    'src/main/startup/configure-process.ts': (s) =>
      once(
        s,
        '  if (!isDev) {\n    return\n  }\n  const overrideUserDataPath',
        [
          '  if (!isDev || !process.env.ORCA_DEV_USER_DATA_PATH) {',
          "    app.setPath('userData', join(app.getPath('appData'), isDev ? 'MultiOrca Dev' : 'MultiOrca'))",
          '    return',
          '  }',
          '  const overrideUserDataPath'
        ].join('\n')
      ),
    'src/main/startup/runtime-startup/main-process-runtime-launch.ts': (s) =>
      once(
        s,
        'exposeNetworkByDefault: Boolean(serveOptions) || isE2E,',
        'exposeNetworkByDefault: Boolean(serveOptions),'
      ),
    'src/main/updater/updater-service.ts': (s) => {
      for (const call of [
        'checkForUpdates()',
        'checkForUpdatesFromMenu(options)',
        'downloadUpdate()',
        "quitAndInstall('manual')",
        'setupAutoUpdater(mainWindow, opts)'
      ])
        s = once(
          s,
          '  updater.' + call,
          '  return // MultiOrca never installs an upstream client over this bundle.'
        )
      s = once(
        s,
        'function checkForUpdatesFromMenu(options?',
        'function checkForUpdatesFromMenu(_options?'
      )
      s = once(s, '  mainWindow: BrowserWindow | null,', '  _mainWindow: BrowserWindow | null,')
      return once(s, '  opts?: UpdaterSetupOptions', '  _opts?: UpdaterSetupOptions')
    },
    'config/electron-builder.config.cjs': (s) => {
      s = once(s, "const appId = 'com.stablyai.orca'", "const appId = '" + id + "'")
      s = once(s, "  productName: 'Orca',", "  productName: 'MultiOrca',")
      s = once(
        s,
        "  protocols: [{ name: 'Orca', schemes: ['orca'] }],",
        "  protocols: [{ name: 'MultiOrca', schemes: ['multiorca'] }],"
      )
      s = once(s, "    owner: 'stablyai',", "    owner: 'hetiankong',")
      s = once(s, "    repo: devChannelRepo ?? 'orca',", "    repo: 'multiorca',")
      return once(
        s,
        "      ...createPlatformRustHelperResources('darwin'),",
        "      { from: 'multiorca', to: 'multiorca' },\n      ...createPlatformRustHelperResources('darwin'),"
      )
    }
  })
  copyFileSync(
    path('integration/orca/use-split-layout.ts'),
    path('.build/orca/src/renderer/src/app-shell/chrome/use-split-layout.ts')
  )
}
