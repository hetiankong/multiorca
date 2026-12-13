import assert from 'node:assert/strict'
import { stripVTControlCharacters } from 'node:util'

export async function watchTerminal(page) {
  await page.evaluate(() => {
    if (window.multiorcaSmokeTerminalOutput) return
    const streams = new Map()
    window.multiorcaSmokeTerminalOutput = streams
    window.api.pty.onData(({ id, data }) => {
      streams.set(id, `${streams.get(id) ?? ''}${data}`.slice(-32_768))
    })
  })
}

const findActiveTerminal = `
  function findActiveTerminal() {
    const tabs = [...document.querySelectorAll('[data-testid="sortable-tab"]')];
    const tabId = tabs.find((tab) => tab.dataset.active === 'true')?.dataset.tabId;
    const panes = [...document.querySelectorAll('.terminal-pane-root [data-pty-id]')];
    const pane = panes.find((pane) => pane.closest('.terminal-pane-root')?.dataset.terminalTabId === tabId &&
      pane.hasAttribute('data-active-pane')) ??
      panes.find((pane) => pane.closest('.terminal-pane-root')?.dataset.terminalTabId === tabId) ??
      panes.find((pane) => pane.getBoundingClientRect().width > 0 && pane.getBoundingClientRect().height > 0);
    return { pane, tabCount: tabs.length, tabId: pane?.closest('.terminal-pane-root')?.dataset.terminalTabId };
  }
`

export async function terminalState(page) {
  const state = await page.evaluate(`(async () => {
    ${findActiveTerminal}
    const { pane, tabCount, tabId } = findActiveTerminal();
    const ptyId = pane?.dataset.ptyId;
    if (!ptyId) return null;
    const hasPty = await window.api.pty.hasPty(ptyId);
    const snapshot = hasPty ? await window.api.pty.getMainBufferSnapshot(ptyId, { scrollbackRows: 160 }) : null;
    return { tabId, tabCount, ptyId, hasPty,
      captured: [snapshot?.data, window.multiorcaSmokeTerminalOutput?.get(ptyId)] };
  })()`)
  if (!state) return null
  const lines = state.captured.flatMap((part) =>
    stripVTControlCharacters(part ?? '').split(/\r\n|[\r\n]/)
  )
  return { ...state, lines }
}

export async function terminalCommand(page, command) {
  const didFocus = await page.evaluate(`(() => {
    ${findActiveTerminal}
    const input = findActiveTerminal().pane?.querySelector('.xterm-helper-textarea');
    input?.focus();
    return Boolean(input && document.activeElement === input);
  })()`)
  assert.ok(didFocus, 'The visible terminal did not have a DOM keyboard input')
  await page.keyboard.type(command)
  await page.keyboard.press('Enter')
}

export function terminalValue(state, key) {
  const prefix = `${key}:`
  return state?.lines.find((line) => line.startsWith(prefix))?.slice(prefix.length)
}

export async function terminalGeometry(page) {
  return page.evaluate(`(async () => {
    ${findActiveTerminal}
    const { pane } = findActiveTerminal();
    const xterm = pane?.querySelector('.xterm');
    if (!xterm) return null;
    const bounds = xterm.getBoundingClientRect();
    const wrapper = pane.getBoundingClientRect();
    const width = Math.min(bounds.right, wrapper.right) - Math.max(bounds.left, wrapper.left);
    const height = Math.min(bounds.bottom, wrapper.bottom) - Math.max(bounds.top, wrapper.top);
    return {
      xtermWidthCssPx: Math.round(width),
      xtermHeightCssPx: Math.round(height),
      orcaPaneWidthCssPx: Math.round(document.body.getBoundingClientRect().width),
      appliedPtyGrid: await window.api.pty.getSize(pane.dataset.ptyId),
    };
  })()`)
}

export function activeTerminalText(state) {
  const [snapshot, stream = ''] = state?.captured ?? []
  // ESC [ 3 J clears scrollback before the synthetic screenshot. Ignore the earlier test stream.
  const freshStream = stream.split('\u001b[3J').at(-1)
  return stripVTControlCharacters(snapshot || freshStream)
}
