import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const SEATBELT = '/usr/bin/sandbox-exec'

const executableWrapper = `#!/bin/sh
exec /usr/bin/sandbox-exec -f "$MULTIORCA_SMOKE_SANDBOX" "$MULTIORCA_SMOKE_ELECTRON" "$@"
`

const foregroundObserver = `
ObjC.import('AppKit');
const stream = $.NSFileHandle.fileHandleWithStandardError;
function log(value) {
  stream.writeData($(String(value) + '\\n').dataUsingEncoding($.NSUTF8StringEncoding));
}
let last = -1;
while (true) {
  const application = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  const pid = Number(application.processIdentifier);
  if (pid !== last) log(pid);
  last = pid;
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.025));
}
`

const sandboxProbe = `
const assert = require('node:assert/strict');
const { writeFileSync } = require('node:fs');
const { connect } = require('node:net');

async function verifyNetwork(port, expected) {
  const outcome = await new Promise((resolve) => {
    const connection = connect({ host: '127.0.0.1', port });
    connection.once('connect', () => { connection.destroy(); resolve('connected'); });
    connection.once('error', (error) => resolve(error.code));
  });
  assert.ok(expected.includes(outcome), 'Unexpected sandbox network result: ' + outcome);
}

(async () => {
  const [allowedPort, deniedPort, writeTarget] = process.argv.slice(1);
  assert.throws(() => writeFileSync(writeTarget, 'escaped'), { code: 'EPERM' });
  await verifyNetwork(Number(allowedPort), ['connected']);
  await verifyNetwork(Number(deniedPort), ['EPERM', 'EACCES']);
})().catch((error) => { console.error(error); process.exitCode = 1; });
`

function seatbeltPolicy(root, fixturePort, electron, appDirectory) {
  const protectedHomePaths = [
    '.aws',
    '.claude',
    '.codex',
    '.config',
    '.docker',
    '.gitconfig',
    '.gnupg',
    '.kube',
    '.multica',
    '.netrc',
    '.npmrc',
    '.paseo',
    '.ssh',
    'Library/Keychains',
    'Library/Application Support/Orca',
    'Library/Application Support/Multica'
  ]
  const privatePaths = protectedHomePaths.map(
    (name) => `(subpath ${JSON.stringify(join(homedir(), name))})`
  )
  const electronBundle = realpathSync(join(electron, '..', '..', '..'))
  assert.ok(
    electronBundle.endsWith('.app'),
    'The raw Electron executable must be inside its original macOS bundle'
  )
  return `(version 1)
(allow default)
(deny network*)
(allow network-inbound network-bind (local ip "localhost:*"))
(allow network-inbound network-bind (local unix-socket (subpath ${JSON.stringify(root)})))
(allow network-outbound (remote unix-socket (subpath ${JSON.stringify(root)})))
(allow network-outbound (remote ip "localhost:${fixturePort}"))
(deny file-write*)
(allow file-write* (subpath ${JSON.stringify(root)}) (literal "/dev/null") (literal "/dev/tty")
  (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$"))
(deny file-read* ${privatePaths.join('\n  ')})
(deny process-exec (literal "/bin/launchctl") (literal "/usr/bin/open")
  (literal "/usr/bin/osascript") (literal "/usr/bin/login") (literal "/usr/bin/ssh"))
(deny process-exec (subpath "/Applications") (subpath "/opt/homebrew") (subpath "/usr/local")
  (subpath ${JSON.stringify(homedir())}))
(allow process-exec (literal ${JSON.stringify(realpathSync(process.execPath))})
  (subpath ${JSON.stringify(electronBundle)}) (subpath ${JSON.stringify(realpathSync(appDirectory))}))
`
}

async function verifySandbox(policy, fixturePort, root) {
  const denied = createServer()
  denied.listen(0, '127.0.0.1')
  await once(denied, 'listening')
  const unrelated = mkdtempSync(join(realpathSync('/tmp'), 'multi-smoke-unrelated-'))
  try {
    execFileSync(
      SEATBELT,
      [
        '-f',
        policy,
        process.execPath,
        '-e',
        sandboxProbe,
        String(fixturePort),
        String(denied.address().port),
        join(unrelated, 'canary')
      ],
      { timeout: 5_000, env: { PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root }, stdio: 'pipe' }
    )
  } finally {
    denied.close()
    rmSync(unrelated, { force: true, recursive: true })
  }
}

export async function prepareIsolation(electron, fixture, appDirectory) {
  const root = mkdtempSync(join(realpathSync('/tmp'), 'multi-smoke-'))
  const home = join(root, 'home')
  const userData = join(root, 'orca')
  const temp = join(root, 'tmp')
  const bin = join(root, 'bin')
  const dotMultica = join(home, '.multica')
  for (const directory of [userData, temp, bin, dotMultica, 'config', 'data', 'cache', 'state'].map(
    (directory) => (directory.startsWith('/') ? directory : join(home, directory))
  ))
    mkdirSync(directory, { mode: 0o700, recursive: true })

  const defaultMulticaConfig = join(dotMultica, 'config.json')
  const defaultCanary = '{"server_url":"http://fixture-default-profile.invalid"}\n'
  writeFileSync(defaultMulticaConfig, defaultCanary, { mode: 0o600 })
  const multicaConfig = join(dotMultica, 'desktop.json')
  writeFileSync(
    multicaConfig,
    JSON.stringify({
      schemaVersion: 1,
      apiUrl: fixture.url,
      wsUrl: fixture.wsUrl,
      appUrl: fixture.url
    }),
    { mode: 0o600 }
  )

  const shim = join(bin, 'multiorca-smoke-command')
  writeFileSync(shim, '#!/bin/sh\nprintf "%s\\n" "path-shim-ok"\n', { mode: 0o700 })
  const policy = join(root, 'sandbox.sb')
  const executablePath = join(root, 'electron')
  const observer = join(root, 'observe.js')
  writeFileSync(policy, seatbeltPolicy(root, fixture.port, electron, appDirectory), { mode: 0o600 })
  writeFileSync(executablePath, executableWrapper, { mode: 0o700 })
  writeFileSync(observer, foregroundObserver, { mode: 0o600 })

  try {
    await verifySandbox(policy, fixture.port, root)
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }

  return {
    root,
    home,
    userData,
    executablePath,
    observer,
    defaultMulticaConfig,
    defaultCanary,
    env: {
      HOME: home,
      TMPDIR: temp,
      PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
      SHELL: '/bin/sh',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      XDG_CONFIG_HOME: join(home, 'config'),
      XDG_CACHE_HOME: join(home, 'cache'),
      XDG_DATA_HOME: join(home, 'data'),
      XDG_STATE_HOME: join(home, 'state'),
      ZDOTDIR: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      ORCA_BACKGROUND_LAUNCH: '1',
      ORCA_E2E_HEADLESS: '1',
      ORCA_E2E_HOME_DIR: home,
      ORCA_E2E_USER_DATA_DIR: userData,
      ORCA_E2E_ONBOARDING_AGENT_SURFACE_ARM: 'treatment',
      ORCA_DISABLE_MACOS_LOGIN_SHELL: '1',
      MULTIORCA_SMOKE_SANDBOX: policy,
      MULTIORCA_SMOKE_ELECTRON: electron
    }
  }
}

export async function observeForeground(isolation) {
  const process = spawn('/usr/bin/osascript', ['-l', 'JavaScript', isolation.observer], {
    cwd: isolation.root,
    env: { HOME: isolation.home, PATH: '/usr/bin:/bin', TMPDIR: isolation.root },
    stdio: ['ignore', 'ignore', 'pipe']
  })
  let received = ''
  process.stderr.setEncoding('utf8').on('data', (chunk) => {
    received += chunk
  })
  const exited = once(process, 'exit')
  for (let attempt = 0; attempt < 80 && !/^\d+\n/m.test(received); attempt += 1) await delay(25)
  if (!/^\d+\n/m.test(received)) {
    process.kill()
    throw new Error(`Could not start the macOS foreground observer: ${received.trim()}`)
  }
  return {
    async stop(browserPid) {
      assert.equal(process.exitCode, null, 'The macOS foreground observer exited early')
      process.kill()
      await exited
      const visitedPids = received.trim().split('\n').map(Number)
      assert.ok(!visitedPids.includes(browserPid), 'Electron took macOS foreground focus')
      return { observedTransitions: visitedPids.length - 1, candidateBecameForeground: false }
    }
  }
}
