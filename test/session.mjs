import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { createServer as tcpServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import {
  close,
  desktop,
  electron,
  foregroundObserver,
  listen,
  node,
  probe,
  sandboxProfile,
  seatbelt
} from './daemon.mjs'
import { observeForeground } from './support/isolation.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const { WebSocketServer } = createRequire(new URL('../.build/orca/package.json', import.meta.url))(
  'ws'
)
const email = 'synthetic-owner@example.test'
const code = '936157'
const token = 'synthetic-desktop-session'
const pat = 'mul_synthetic_desktop_daemon_profile'
const stamp = '2026-08-05T12:00:00Z'
const user = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Synthetic owner',
  email,
  language: null,
  onboarded_at: stamp,
  onboarding_questionnaire: { source: 'other' },
  star_prompt_starred_at: stamp
}
const workspace = {
  id: '22222222-2222-4222-8222-222222222222',
  slug: 'synthetic-workspace',
  name: 'Synthetic Workspace',
  created_at: stamp,
  updated_at: stamp
}
const issue = {
  id: '33333333-3333-4333-8333-333333333333',
  workspace_id: workspace.id,
  number: 1,
  identifier: 'FIX-1',
  title: 'Synthetic integration issue',
  description: null,
  status: 'todo',
  priority: 'none',
  assignee_type: null,
  assignee_id: null,
  creator_type: 'member',
  creator_id: user.id,
  parent_issue_id: null,
  project_id: null,
  position: 0,
  start_date: null,
  due_date: null,
  metadata: {},
  properties: {},
  created_at: stamp,
  updated_at: stamp
}
const otherWorkspace = {
  ...workspace,
  id: '66666666-6666-4666-8666-666666666666',
  slug: 'synthetic-second-workspace',
  name: 'Synthetic Workspace Two'
}
const otherIssue = {
  ...issue,
  id: '77777777-7777-4777-8777-777777777777',
  workspace_id: otherWorkspace.id,
  identifier: 'OTHER-1',
  title: 'Synthetic second workspace issue'
}
const workspaces = [workspace, otherWorkspace]
const workspaceSlugs = new Set(workspaces.map(({ slug }) => slug))
const updatedTitle = 'Synthetic live issue update'
const inboxItem = {
  id: '44444444-4444-4444-8444-444444444444',
  workspace_id: workspace.id,
  recipient_id: user.id,
  actor_type: 'member',
  actor_id: '55555555-5555-4555-8555-555555555555',
  issue_id: issue.id,
  issue_identifier: issue.identifier,
  issue_title: updatedTitle,
  type: 'status_changed',
  details: { from: 'todo', to: 'in_progress' },
  created_at: stamp,
  read_at: null,
  archived_at: null
}

function json(response, body, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

async function readJSON(request) {
  let body = ''
  for await (const chunk of request) {
    body += chunk
    if (body.length > 32_768) throw new Error('Oversized fixture request')
  }
  return JSON.parse(body)
}

function mock(slow) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 4096 })
  const authed = new Map()
  const calls = []
  const violations = []
  const upgrades = []
  const events = { upgraded: 0, authenticated: 0, pushed: 0, closed: 0 }
  let updated = false
  const server = createServer((request, response) => {
    void reply(request, response).catch((error) => json(response, { error: error.message }, 500))
  })
  async function reply(request, response) {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname
    const method = request.method
    const authorization = request.headers.authorization
    const authenticated = authorization === `Bearer ${token}`
    const workspaceSlug = request.headers['x-workspace-slug']
    calls.push({ method, pathname, authenticated, workspace: workspaceSlug })
    const scopedIssue = workspaceSlug === otherWorkspace.slug ? otherIssue : issue
    const shownIssue =
      updated && scopedIssue === issue ? { ...issue, title: updatedTitle } : scopedIssue
    if (slow && !pathname.startsWith('/fixture/')) await delay(180)
    if (authorization && !authenticated) violations.push('unexpected REST authorization')
    if (method === 'OPTIONS') {
      response.writeHead(204)
      return response.end()
    }
    if (method === 'GET' && pathname === '/fixture/connection-state') {
      return json(response, {
        active: authed.size,
        activeWorkspaces: [...authed.values()],
        authenticated: events.authenticated,
        closed: events.closed
      })
    }
    if (pathname === '/api/config')
      return json(response, { feature_flags: {}, allow_signup: false })
    if (method === 'POST' && ['/auth/send-code', '/auth/verify-code'].includes(pathname)) {
      const data = await readJSON(request)
      if (data.email !== email) return json(response, { error: 'unexpected synthetic email' }, 400)
      if (pathname === '/auth/send-code') return json(response, { ok: true })
      if (data.code !== code) return json(response, { error: 'unexpected synthetic code' }, 400)
      return json(response, { token, user })
    }
    if (pathname === '/fixture/push' && method === 'POST') {
      const targets = [...authed].filter(([, slug]) => slug === workspace.slug)
      if (!authenticated || !targets.length)
        return json(response, { error: 'no authorized socket' }, 409)
      if (updated) return json(response, { ok: true })
      updated = true
      for (const [socket] of targets) {
        socket.send(
          JSON.stringify({
            type: 'issue:updated',
            payload: { issue: { ...issue, title: updatedTitle }, title_changed: true }
          })
        )
        socket.send(JSON.stringify({ type: 'inbox:new', payload: { item: inboxItem } }))
        events.pushed += 2
      }
      return json(response, { ok: true })
    }
    if (authenticated && method === 'POST' && pathname === '/api/issues/table/rows') {
      const body = await readJSON(request)
      if (!workspaceSlugs.has(workspaceSlug))
        return json(response, { error: 'missing fixture workspace context' }, 400)
      const rows =
        !body.parent_id && (!body.group_key || /(^|:)todo$/.test(body.group_key))
          ? [{ issue: shownIssue, direct_child_count: 0 }]
          : []
      return json(response, {
        query_fingerprint: 'fixture',
        group_key: body.group_key,
        parent_id: body.parent_id,
        total: 1,
        branch_total: rows.length,
        rows,
        next_cursor: null
      })
    }
    request.resume()
    if (!authenticated) return json(response, { error: 'fixture authentication required' }, 401)
    if (method === 'POST' && pathname === '/api/tokens') return json(response, { token: pat })
    if (method === 'POST' && /^\/api\/issues\/[^/]+\/collab-ticket$/.test(pathname)) {
      return json(response, { enabled: false })
    }
    if (method === 'POST' && /^\/api\/issues\/[^/]+\/comments\/trigger-preview$/.test(pathname)) {
      return json(response, { agents: [] })
    }
    if (method === 'POST' && /^\/api\/inbox\/issues\/[^/]+\/read$/.test(pathname)) {
      return json(response, { count: 0 })
    }
    if (method === 'POST' && pathname === '/api/issues/table/facets') {
      return json(response, {
        query_fingerprint: 'fixture',
        total: 1,
        facets: [{ kind: 'status', values: [{ key: 'todo', count: 1 }] }]
      })
    }
    if (
      method === 'POST' &&
      /^(\/api\/issues\/[^/]+\/read|\/api\/client-usage|\/auth\/logout)$/.test(pathname)
    ) {
      return json(response, { ok: true })
    }
    if (method !== 'GET') {
      violations.push(`unexpected mutation ${method} ${pathname}`)
      return json(response, { error: 'fixture cannot mutate application records' }, 403)
    }
    if (pathname === '/api/me') return json(response, user)
    if (pathname === '/api/workspaces') return json(response, workspaces)
    const requestedWorkspace = workspaces.find(
      ({ id, slug }) =>
        pathname === `/api/workspaces/${id}` || pathname === `/api/workspaces/${slug}`
    )
    if (requestedWorkspace) return json(response, requestedWorkspace)
    if (pathname === '/api/issues') return json(response, { issues: [shownIssue], total: 1 })
    if (pathname === '/api/issues/search') return json(response, { issues: [shownIssue] })
    if (
      [`/api/issues/${scopedIssue.id}`, `/api/issues/${scopedIssue.identifier}`].includes(pathname)
    ) {
      return json(response, shownIssue)
    }
    if (pathname === '/api/inbox/unread-summary') {
      return json(response, updated ? [{ workspace_id: workspace.id, count: 1 }] : [])
    }
    if (pathname === '/api/inbox') {
      return json(response, updated && workspaceSlug === workspace.slug ? [inboxItem] : [])
    }
    if (pathname.endsWith('/members'))
      return json(response, [{ user_id: user.id, ...user, role: 'owner' }])
    if (pathname === '/api/issue-statuses') return json(response, { statuses: [] })
    if (pathname === '/api/projects') return json(response, { projects: [], total: 0 })
    if (pathname === '/api/docs') return json(response, { folders: [], docs: [] })
    if (pathname === '/api/autopilots') return json(response, { autopilots: [], total: 0 })
    if (pathname === '/api/agent-run-counts') return json(response, {})
    if (pathname === '/api/issue-view-preferences') return json(response, { preferences: [] })
    if (pathname === '/api/issues/subscribed') return json(response, { issue_ids: [] })
    if (pathname.startsWith('/api/search-index/')) return json(response, {}, 404)
    if (pathname.startsWith('/api/')) return json(response, [])
    return json(response, {}, 404)
  }
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const origin = request.headers.origin ?? null
    const workspaceSlug = url.searchParams.get('workspace_slug')
    upgrades.push({
      path: url.pathname,
      workspace: workspaceSlug,
      hasTokenInUrl: url.searchParams.has('token'),
      origin
    })
    // The official backend allows native clients that omit Origin. In this
    // hidden file-backed Electron surface the browser emits no Origin header.
    if (
      url.pathname !== '/ws' ||
      !workspaceSlugs.has(workspaceSlug) ||
      url.searchParams.has('token') ||
      origin !== null
    ) {
      violations.push('unexpected WebSocket upgrade')
      socket.destroy()
      return
    }
    events.upgraded += 1
    sockets.handleUpgrade(request, socket, head, (ws) => {
      ws.on('message', async (data) => {
        let frame
        try {
          frame = JSON.parse(data)
        } catch {
          violations.push('invalid WebSocket frame')
          ws.close()
          return
        }
        if (!authed.has(ws)) {
          if (frame.type !== 'auth' || frame.payload?.token !== token) {
            violations.push('unexpected WebSocket authorization')
            ws.close()
            return
          }
          if (slow) await delay(2_000)
          if (ws.readyState !== 1 || authed.has(ws)) return
          authed.set(ws, workspaceSlug)
          events.authenticated += 1
          ws.send(JSON.stringify({ type: 'auth_ack' }))
        } else if (frame.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }))
        } else {
          violations.push(`unexpected WebSocket event ${frame.type}`)
        }
      })
      ws.on('close', () => {
        if (authed.delete(ws)) events.closed += 1
      })
      ws.on('error', () => {})
    })
  })
  return {
    server,
    calls,
    violations,
    events,
    upgrades,
    async stop() {
      for (const ws of sockets.clients) ws.terminate()
      sockets.close()
      await close(server)
    }
  }
}

async function run() {
  const ciRepro = process.env.MULTIORCA_SESSION_CI_REPRO === '1'
  const output = join(repo, '.cache/session')
  await mkdir(output, { recursive: true, mode: 0o700 })
  const reportPath = join(output, 'result.json')
  await rm(reportPath, { force: true })
  const root = await mkdtemp(join(realpathSync('/tmp'), 'multiorca-session-'))
  const boundary = await mkdtemp(join(output, 'boundary-'))
  const backend = mock(ciRepro)
  const excluded = tcpServer((socket) => {
    excludedHits += 1
    socket.destroy()
  })
  let excludedHits = 0
  let foreground, child, exit, diagnostics
  let stage = 'setup disposable fixture'
  try {
    const [port, deniedPort] = await Promise.all([listen(backend.server), listen(excluded)])
    const url = `http://127.0.0.1:${port}`
    const userData = join(root, 'user-data')
    const env = {
      HOME: join(root, 'home'),
      TMPDIR: join(root, 'tmp'),
      PATH: '/usr/bin:/bin',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      ORCA_BACKGROUND_LAUNCH: '1'
    }
    for (const directory of [join(userData, 'Multica'), join(env.HOME, '.multica'), env.TMPDIR]) {
      await mkdir(directory, { mode: 0o700, recursive: true })
    }
    const configPath = join(userData, 'Multica', 'server.json')
    const hostConfig = {
      schemaVersion: 1,
      apiUrl: url,
      appUrl: url,
      wsUrl: `ws://127.0.0.1:${port}/ws`
    }
    const canary = join(boundary, 'canary')
    const defaultProfile = join(env.HOME, '.multica', 'config.json')
    const control = '{"fixture":"untouched"}'
    for (const file of [canary, defaultProfile]) await writeFile(file, control, { mode: 0o600 })
    await writeFile(configPath, JSON.stringify(hostConfig), { mode: 0o600 })
    await writeFile(
      join(root, 'arguments.json'),
      JSON.stringify({
        root,
        userData,
        desktop,
        hostConfig,
        deniedPort,
        email,
        code,
        token,
        userId: user.id,
        workspace,
        otherWorkspace,
        issue,
        otherIssue,
        updatedTitle,
        ciRepro,
        profileDir: join(env.HOME, '.multica', 'profiles', `multiorca-127.0.0.1-${port}`)
      }),
      { mode: 0o600 }
    )
    await copyFile(join(repo, 'test/session-harness.cjs'), join(root, 'main.cjs'))
    await writeFile(join(root, 'blank.html'), '<!doctype html><html><body></body></html>')
    await writeFile(
      join(root, 'package.json'),
      '{"name":"multiorca-session-fixture","main":"main.cjs"}'
    )
    const policy = join(root, 'sandbox.sb')
    stage = 'verify Seatbelt controls'
    // The shared policy permits only the built desktop subtree inside the real
    // home. The native toolbar and host live beside it in the same staged tree.
    const hostRoot = dirname(desktop)
    const orcaManifest = join(dirname(hostRoot), 'package.json')
    const hostSources = `(allow file-read* (subpath ${JSON.stringify(hostRoot)})
  (literal ${JSON.stringify(orcaManifest)}))\n`
    await writeFile(policy, sandboxProfile(root, realpathSync(homedir()), port, null) + hostSources)
    execFileSync(
      seatbelt,
      [
        '-f',
        policy,
        node,
        '-e',
        probe,
        String(port),
        String(deniedPort),
        canary,
        join(root, 'probe-write')
      ],
      { cwd: root, env, timeout: 5_000 }
    )
    const observer = join(root, 'observe.js')
    stage = 'start foreground observer'
    await writeFile(observer, foregroundObserver)
    foreground = await observeForeground({ root, home: env.HOME, observer })
    stage = 'run hidden Electron'
    const ciArgs = ciRepro
      ? ['--force-device-scale-factor=1', '--lang=en-US', '-AppleLanguages', '(en-US)']
      : []
    child = spawn(
      seatbelt,
      ['-f', policy, electron, '--no-sandbox', root, `--user-data-dir=${userData}`, ...ciArgs],
      {
        cwd: root,
        env,
        stdio: 'ignore'
      }
    )
    const deadline = setTimeout(() => child.kill('SIGKILL'), 180_000)
    try {
      const [status, signal] = await once(child, 'close')
      exit = signal ?? status
      assert.equal(status, 0, 'Expected a successful renderer exit')
    } finally {
      clearTimeout(deadline)
    }
    stage = 'validate fixture evidence'
    const report = JSON.parse(await readFile(join(root, 'result.json'), 'utf8'))
    assert.equal(await readFile(defaultProfile, 'utf8'), control)
    assert.equal(await readFile(canary, 'utf8'), control)
    assert.equal(excludedHits, 0, 'The renderer connected to the excluded loopback port')
    assert.deepEqual(
      backend.violations,
      [],
      'The fixture received an unexpected auth or write attempt'
    )
    for (const pathname of ['/auth/send-code', '/auth/verify-code']) {
      assert.equal(
        backend.calls.filter((call) => call.method === 'POST' && call.pathname === pathname).length,
        1
      )
    }
    for (const pathname of ['/api/workspaces', '/api/me', '/api/issues/table/rows']) {
      assert.ok(
        backend.calls.some((call) => call.pathname === pathname && call.authenticated),
        `Missing authenticated request for ${pathname}`
      )
    }
    for (const { slug } of workspaces) {
      assert.ok(
        backend.calls.some(
          (call) =>
            call.pathname === '/api/issues/table/rows' &&
            call.workspace === slug &&
            call.authenticated
        ),
        'Both workspace issue lists must use authenticated workspace-scoped API requests'
      )
    }
    assert.ok(backend.calls.some((call) => call.pathname === '/api/tokens' && call.authenticated))
    assert.ok(backend.events.pushed >= 2)
    assert.ok(backend.events.authenticated >= 4)
    assert.ok(backend.upgrades.some((upgrade) => upgrade.workspace === otherWorkspace.slug))
    assert.equal(
      backend.events.authenticated,
      backend.events.closed,
      'Logout left an authenticated WebSocket alive'
    )
    report.websocket = backend.events
    report.foreground = await foreground.stop(child.pid)
    foreground = undefined
    await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
    console.log('Desktop session, workspace tabs, issues, realtime, and logout passed.')
  } catch (error) {
    diagnostics = await readFile(join(root, 'diagnostics.json'), 'utf8')
      .then((value) => JSON.parse(value))
      .catch(() => null)
    const counts = Object.fromEntries(
      [
        '/auth/send-code',
        '/auth/verify-code',
        '/api/me',
        '/api/workspaces',
        '/api/issues/table/rows',
        '/api/inbox/unread-summary',
        '/fixture/push'
      ].map((pathname) => [
        pathname,
        backend.calls.filter((call) => call.pathname === pathname && call.method !== 'OPTIONS')
          .length
      ])
    )
    console.error(
      'Session failure ' +
        JSON.stringify({
          stage,
          exit,
          checks: diagnostics,
          http: counts,
          scopedIssueRequests: workspaces.map(
            ({ slug }) =>
              backend.calls.filter(
                (call) =>
                  call.pathname === '/api/issues/table/rows' &&
                  call.workspace === slug &&
                  call.authenticated
              ).length
          ),
          websocket: backend.events,
          rejectedRequests: backend.violations.length,
          error: error.code === 'ERR_ASSERTION' ? 'assertion-failed' : 'exception'
        })
    )
    process.exitCode = 1
  } finally {
    await close(excluded)
    await backend.stop()
    try {
      if (foreground) await foreground.stop(child?.pid)
    } finally {
      await writeFile(
        join(output, 'electron.log'),
        JSON.stringify(
          diagnostics ??
            (await readFile(join(root, 'diagnostics.json'), 'utf8')
              .then((value) => JSON.parse(value))
              .catch(() => null)),
          null,
          2
        ) + '\n',
        { mode: 0o600 }
      )
      await writeFile(
        join(output, 'requests.json'),
        JSON.stringify(backend.calls, null, 2) + '\n',
        { mode: 0o600 }
      )
      await writeFile(
        join(output, 'websocket.json'),
        JSON.stringify(
          {
            ...backend.events,
            upgrades: backend.upgrades,
            violations: backend.violations
          },
          null,
          2
        ) + '\n',
        { mode: 0o600 }
      )
      await rm(boundary, { recursive: true, force: true })
      await rm(root, { recursive: true, force: true })
    }
  }
}

run().catch(() => {
  console.error('Session fixture setup or cleanup failed')
  process.exitCode = 1
})
