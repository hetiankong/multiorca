'use strict'
const modes = ['orca', 'multica', 'split']
function shortcut(input, mode) {
  if (
    input.type !== 'keyDown' ||
    !input.meta ||
    !input.control ||
    input.shift ||
    input.alt ||
    input.isAutoRepeat
  )
    return null
  if (/^[123]$/.test(input.key)) return modes[Number(input.key) - 1]
  if (input.key === 'ArrowLeft' || input.key === 'ArrowRight')
    return modes[(modes.indexOf(mode) + (input.key === 'ArrowLeft' ? 2 : 1)) % 3]
  return null
}
function layout(width, height, mode, ratio = 0.5) {
  const top = Math.min(44, height)
  const left =
    mode === 'multica'
      ? 0
      : mode === 'split'
        ? Math.round(width * Math.min(0.72, Math.max(0.28, ratio)))
        : width
  return {
    top,
    left,
    guest: { x: left, y: top, width: Math.max(1, width - left), height: Math.max(1, height - top) }
  }
}
function endpoint(input, socket = false) {
  const url = new URL(input)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  const allowed = socket
    ? ['wss:', ...(local ? ['ws:'] : [])]
    : ['https:', ...(local ? ['http:'] : [])]
  if (
    !allowed.includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    url.href.length > 2048
  )
    throw new Error('Use HTTPS or a local loopback address without credentials.')
  return url.href.replace(/\/$/, '')
}
function serverConfig(values) {
  const apiUrl = endpoint(values.apiUrl)
  const appUrl = endpoint(values.appUrl || apiUrl)
  const wsUrl = endpoint(values.wsUrl || apiUrl.replace(/^http/, 'ws') + '/ws', true)
  return { schemaVersion: 1, apiUrl, appUrl, wsUrl }
}
function safeState(raw = {}) {
  return {
    mode: modes.includes(raw?.mode) ? raw.mode : 'orca',
    ratio: Number.isFinite(raw?.ratio) ? Math.min(0.72, Math.max(0.28, raw.ratio)) : 0.5
  }
}
function deepLink(input) {
  const match =
    /^multiorca:\/\/(orca|multica|split)(?:\/(inbox|issues|agents|projects|runtimes)?)?$/.exec(
      input
    )
  if (!match || (match[2] && match[1] === 'orca')) return null
  return { mode: match[1], command: match[2] ? 'go-' + match[2] : null }
}
module.exports = { deepLink, modes, shortcut, layout, serverConfig, safeState, endpoint }
