import test from 'node:test'
import assert from 'node:assert/strict'
import policy from '../integration/host/policy.cjs'
import { once, span } from '../scripts/patch.mjs'
import { lock } from '../scripts/lib.mjs'

test('only the integration shortcuts change the workspace', () => {
  const event = { type: 'keyDown', meta: true, control: true, key: '2' }
  assert.equal(policy.shortcut(event, 'orca'), 'multica')
  assert.equal(policy.shortcut({ ...event, key: 'ArrowLeft' }, 'orca'), 'split')
  assert.equal(policy.shortcut({ ...event, key: 'ArrowRight' }, 'split'), 'orca')
  for (const override of [
    { type: 'keyUp' },
    { meta: false },
    { control: false },
    { isAutoRepeat: true },
    { shift: true },
    { alt: true },
    { key: 'w' }
  ])
    assert.equal(policy.shortcut({ ...event, ...override }, 'orca'), null)
})
test('view bounds follow native pixels and a bounded split', () => {
  assert.deepEqual(policy.layout(1440, 900, 'multica').guest, {
    x: 0,
    y: 44,
    width: 1440,
    height: 856
  })
  for (const width of [560, 1051, 2560])
    for (const ratio of [-1, 0.33, 0.5, 0.55, 1]) {
      const { guest, left } = policy.layout(width, 750, 'split', ratio)
      assert.equal(left + guest.width, width)
      assert.equal(guest.x, left)
      assert.ok(Math.min(guest.width, left) >= Math.floor(width * 0.28))
    }
})
test('state cannot inject launch options or an invalid mode', () => {
  assert.deepEqual(policy.safeState({ mode: 'unknown', ratio: Infinity, path: 'other' }), {
    mode: 'orca',
    ratio: 0.5
  })
  assert.deepEqual(policy.safeState({ mode: 'split', ratio: 0 }), { mode: 'split', ratio: 0.28 })
})
test('self-host settings separate API, websocket and web origins', () => {
  assert.deepEqual(
    policy.serverConfig({ apiUrl: 'http://127.0.0.1:9876/', appUrl: 'https://app.example.org/' }),
    {
      schemaVersion: 1,
      apiUrl: 'http://127.0.0.1:9876',
      appUrl: 'https://app.example.org',
      wsUrl: 'ws://127.0.0.1:9876/ws'
    }
  )
  for (const url of [
    'http://example.org',
    'data:,hello',
    'https://admin:pass@example.org',
    'https://test.example.org/?secret=key',
    'file:///x',
    'http://localhost.invalid',
    'javascript:alert(1)'
  ])
    assert.throws(() => policy.serverConfig({ apiUrl: url }))
  assert.throws(() =>
    policy.serverConfig({ apiUrl: 'https://example.org', wsUrl: 'ws://example.org' })
  )
})
test('fail closed if an upstream edit point moved or duplicated', () => {
  assert.equal(once('abc', 'b', 'x'), 'axc')
  assert.equal(span('abccde', 'b', 'd', 'x'), 'axde')
  assert.throws(() => once('abc', 'd', ''))
  assert.throws(() => once('aaa', 'a', 'x'))
  assert.throws(() => span('abc', 'c', 'b', 'x'))
})
test('build inputs are commits, not floating source refs', () => {
  for (const pin of Object.values(lock)) {
    assert.match(pin.commit, /^[0-9a-f]{40}$/)
    assert.match(pin.sha256, /^[0-9a-f]{64}$/)
    assert.match(pin.tag, /^v\d+\.\d+\.\d+$/)
  }
  assert.match(lock.multica.cliSha256, /^[0-9a-f]{64}$/)
})
