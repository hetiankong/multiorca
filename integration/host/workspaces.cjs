'use strict'
const { createHash } = require('node:crypto')

const digest = (value) => createHash('sha256').update(value).digest('hex')
const validId = (id) =>
  typeof id === 'string' && id.length > 0 && id.length <= 256 && !/\s/.test(id)
const empty = (status) => ({ status, activeId: null, items: [], pins: [] })

// Persist IDs only. The list, names and active tab always come from the
// currently authenticated embedded Desktop renderer, never a saved snapshot.
class WorkspacePins {
  constructor(apiUrl, saved, write) {
    this.apiUrl = apiUrl
    this.write = write
    this.saved = new Map()
    for (const [scope, ids] of Object.entries(saved ?? {})) {
      if (!/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(scope) || !Array.isArray(ids)) continue
      const pins = [...new Set(ids.filter(validId))]
      if (pins.length) this.saved.set(scope, pins)
    }
    this.receive({ status: 'loading' })
  }

  get warmStart() {
    if (!this.apiUrl) return false
    const prefix = digest(this.apiUrl) + '.'
    return [...this.saved.keys()].some((scope) => scope.startsWith(prefix))
  }

  receive(snapshot, apiUrl = this.apiUrl) {
    this.accountId = this.scope = null
    this.view = empty('unavailable')
    if (snapshot?.status === 'loading' || snapshot?.status === 'signedOut') {
      this.view.status = snapshot.status
      return this.view
    }
    if (
      snapshot?.status !== 'ready' ||
      !validId(snapshot.accountId) ||
      !Array.isArray(snapshot.items) ||
      !apiUrl
    )
      return this.view

    const items = []
    const seen = new Set()
    for (const item of snapshot.items) {
      if (!validId(item?.id) || !validId(item.slug) || seen.has(item.id)) continue
      const name = typeof item.name === 'string' ? item.name.trim().slice(0, 256) : ''
      items.push({ id: item.id, slug: item.slug, name: name || item.slug })
      seen.add(item.id)
    }
    this.accountId = snapshot.accountId
    this.scope = digest(apiUrl) + '.' + digest(this.accountId)
    const pins = (this.saved.get(this.scope) || []).filter((id) => seen.has(id))
    const activeId = seen.has(snapshot.activeId) ? snapshot.activeId : null
    this.view = { status: 'ready', items, activeId, pins }
    return this.view
  }

  target(id) {
    if (!this.scope || !this.view.items.some((item) => item.id === id)) return null
    return { accountId: this.accountId, id }
  }

  toggle(id) {
    if (!this.target(id)) return false
    const current = this.view.pins
    const pins = current.includes(id) ? current.filter((pin) => pin !== id) : [...current, id]
    const next = new Map(this.saved)
    if (pins.length) next.set(this.scope, pins)
    else next.delete(this.scope)
    this.write(Object.fromEntries(next))
    this.saved = next
    this.view = { ...this.view, pins }
    return true
  }
}

module.exports = { WorkspacePins }
