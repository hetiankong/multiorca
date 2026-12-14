import test from 'node:test'
import assert from 'node:assert/strict'
import { WorkspacePins } from '../integration/host/workspaces.cjs'

const server = 'https://one.example.test'
const other = 'https://two.example.test'
const items = [
  { id: 'ws-a', slug: 'alpha', name: 'First workspace' },
  { id: 'ws-b', slug: 'beta', name: 'Second workspace' }
]
const signedIn = { status: 'ready', accountId: 'owner', items, activeId: 'ws-a' }

function storage() {
  let file
  return {
    open: (url = server) =>
      new WorkspacePins(url, file, (data) => {
        file = JSON.parse(JSON.stringify(data))
      }),
    read: () => file
  }
}

test('pin order survives a restart without caching identity or workspace names', () => {
  const disk = storage()
  const pins = disk.open()
  assert.equal(pins.warmStart, false)
  pins.receive(signedIn)
  assert.ok(pins.toggle('ws-b'))
  assert.ok(pins.toggle('ws-a'))
  assert.deepEqual(Object.values(disk.read()), [['ws-b', 'ws-a']])
  assert.doesNotMatch(JSON.stringify(disk.read()), /workspace|owner|alpha|beta|example/)
  const fresh = disk.open()
  assert.equal(fresh.warmStart, true)
  assert.deepEqual(fresh.view.pins, [])
  assert.deepEqual(fresh.receive(signedIn).pins, ['ws-b', 'ws-a'])
  assert.ok(fresh.toggle('ws-a'))
  assert.ok(fresh.toggle('ws-b'))
  assert.equal(disk.open().warmStart, false)
})

test('pins and selection are restricted to the current server, account and visible membership', () => {
  const disk = storage()
  const pins = disk.open()
  pins.receive(signedIn)
  pins.toggle('ws-a')
  assert.deepEqual(pins.target('ws-a'), { accountId: 'owner', id: 'ws-a' })
  assert.deepEqual(pins.receive({ ...signedIn, accountId: 'visitor' }).pins, [])
  pins.toggle('ws-b')
  assert.deepEqual(pins.receive(signedIn).pins, ['ws-a'])
  assert.equal(disk.open(other).warmStart, false)
  assert.deepEqual(pins.receive(signedIn, other).pins, [])
  pins.toggle('ws-b')
  assert.deepEqual(disk.open(other).receive(signedIn).pins, ['ws-b'])
  assert.deepEqual(disk.open().receive(signedIn).pins, ['ws-a'])
  const renamed = { ...items[0], name: 'Changed', slug: 'different' }
  const current = pins.receive({ ...signedIn, items: [renamed] })
  assert.deepEqual(current.items, [renamed])
  assert.deepEqual(current.pins, ['ws-a'])
  assert.equal(pins.target('ws-b'), null)
  assert.equal(pins.toggle('ws-b'), false)
  const revoked = pins.receive({ ...signedIn, items: [items[1]] })
  assert.deepEqual(revoked.pins, [])
  assert.equal(revoked.activeId, null)
  assert.equal(pins.target('ws-a'), null)
})

test('sign-out, loading, failures and malformed reports revoke every toolbar action', () => {
  const disk = storage()
  const pins = disk.open()
  pins.receive(signedIn)
  pins.toggle('ws-a')
  for (const snapshot of [
    null,
    {},
    { ...signedIn, status: 'signedOut' },
    { status: 'loading' },
    { status: 'unavailable' },
    { ...signedIn, accountId: null },
    { ...signedIn, items: [{}] }
  ]) {
    const state = pins.receive(snapshot)
    assert.deepEqual(state.items, [])
    assert.deepEqual(state.pins, [])
    assert.equal(pins.target('ws-a'), null)
    assert.equal(pins.toggle('ws-b'), false)
    assert.deepEqual(pins.receive(signedIn).pins, ['ws-a'])
  }
})

test('only unique public metadata reaches the toolbar, and a failed save leaves it unchanged', () => {
  const pins = new WorkspacePins(server, { corrupt: ['a'] }, () => {
    throw new Error('read-only')
  })
  const state = pins.receive({
    ...signedIn,
    items: [{ ...items[0], private: 'hidden' }, items[0], null, { id: 'ws-b' }, { id: 15 }]
  })
  assert.deepEqual(state.items, [items[0]])
  assert.equal(Object.hasOwn(state, 'accountId'), false)
  assert.throws(() => pins.toggle('ws-a'), /read-only/)
  assert.deepEqual(pins.view.pins, [])
  assert.equal(pins.warmStart, false)
})
