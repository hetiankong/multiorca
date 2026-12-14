'use strict'

function workspaceSwitcher($, t, request) {
  const nav = document.querySelector('nav')
  const menu = $('workspace-menu')
  const overflow = $('workspace-overflow')
  const strip = $('workspace-strip')
  const tabs = $('workspace-tabs')
  const picker = $('workspace-picker')
  const popup = $('workspace-popover')
  const list = $('workspace-list')
  const message = $('workspace-message')
  const pinIcon = () => $('pin-icon').content.cloneNode(true)
  const label = (el, text) => {
    el.title = text
    el.setAttribute('aria-label', text)
  }
  let previousList,
    previousTabs,
    anchor = menu

  for (const trigger of [menu, overflow]) {
    trigger.onclick = () => {
      anchor = trigger
      request('workspace-menu')
    }
  }
  picker.onclick = (event) => {
    if (event.target === picker) request('close')
  }
  list.onkeydown = (event) => {
    const row = event.target.closest('.workspace-row')
    if (!row) return
    const column = event.target === row.lastElementChild ? 1 : 0
    const next = {
      ArrowUp: row.previousElementSibling?.children[column],
      ArrowDown: row.nextElementSibling?.children[column],
      ArrowLeft: row.firstElementChild,
      ArrowRight: row.lastElementChild
    }[event.key]
    if (next) {
      event.preventDefault()
      next.focus()
    }
  }
  $('workspace-open').onclick = () => request('mode', 'multica')

  // The toolbar has a fixed height. Fit names between the macOS controls
  // and the runtime tools, allowing extra space for the split slider.
  function fit(positionPopup = false) {
    const left = Math.max(84, $('brand').getBoundingClientRect().right) + 8
    const right = $('tools').getBoundingClientRect().left - 8
    if (!strip.hidden) {
      const available = Math.max(0, right - left - (nav.offsetWidth - strip.offsetWidth) - 2)
      const buttons = [...tabs.children]
      tabs.style.maxWidth = ''
      tabs.hidden = false
      for (const button of buttons) button.hidden = false
      const widths = buttons.map((button) => Math.min(button.offsetWidth, 74) + 2)
      const total = widths.reduce((sum, width) => sum + width, 0)
      const limit = available - (total > available ? 44 : 0)
      let used = 0
      let count = 0
      while (count < buttons.length && used + widths[count] <= limit) used += widths[count++]
      const visible = buttons.slice(0, count)
      const current = buttons.find((button) => button.ariaCurrent === 'true')
      if (count && current && !visible.includes(current)) visible[count - 1] = current
      for (const button of buttons) button.hidden = !visible.includes(button)
      const remaining = buttons.length - count
      tabs.hidden = !count
      tabs.style.maxWidth = Math.max(0, limit) + 'px'
      overflow.hidden = remaining === 0
      overflow.textContent = '+' + remaining
      label(overflow, t('more') + ' · ' + remaining)
    }
    const half = nav.offsetWidth / 2
    nav.style.left = Math.max(left + half, Math.min(innerWidth / 2, right - half)) + 'px'
    // Keep the pin column under the pointer while adding several tabs.
    if (positionPopup && !picker.hidden) {
      const rect = (anchor.hidden ? menu : anchor).getBoundingClientRect()
      const x = rect.left + (rect.width - popup.offsetWidth) / 2
      popup.style.left = Math.max(8, Math.min(innerWidth - 8 - popup.offsetWidth, x)) + 'px'
    }
  }
  window.addEventListener('resize', () => fit(true))
  document.fonts.ready.then(() => fit(true))

  function row(item, name) {
    const fragment = $('workspace-row').content.cloneNode(true)
    const choice = fragment.querySelector('.workspace-choice')
    const pin = fragment.querySelector('.pin-toggle')
    choice.dataset.select = item.id
    choice.querySelector('span').textContent = name
    choice.title = name
    choice.onclick = () => request('select-workspace', item.id)
    pin.dataset.pin = item.id
    pin.append(pinIcon())
    pin.onclick = async () => {
      if (!(await request('pin-workspace', item.id))) {
        message.hidden = false
        message.textContent = t('pinFailed')
      }
    }
    return fragment
  }

  function tab(item, name) {
    const button = document.createElement('button')
    button.dataset.workspace = item.id
    const text = document.createElement('span')
    text.dir = 'auto'
    text.textContent = name
    button.append(pinIcon(), text)
    button.title = name
    button.onclick = () => request('select-workspace', item.id)
    return button
  }

  return (state) => {
    const { items, pins, activeId, status } = state.workspaces
    const byId = new Map(items.map((item) => [item.id, item]))
    const names = new Set()
    const duplicates = new Set()
    for (const { name } of items) {
      if (names.has(name)) duplicates.add(name)
      names.add(name)
    }
    const nameOf = (item) => (duplicates.has(item.name) ? item.name + ' · ' + item.slug : item.name)
    menu.hidden = state.client !== 'desktop'
    label(menu, t('workspaces'))
    menu.ariaExpanded = overflow.ariaExpanded = String(state.picker)
    const opening = picker.hidden && state.picker
    picker.hidden = !state.picker
    const listKey = JSON.stringify(items)
    if (listKey !== previousList) {
      list.replaceChildren(...items.map((item) => row(item, nameOf(item))))
      previousList = listKey
    }
    const tabsKey = JSON.stringify([listKey, pins])
    if (tabsKey !== previousTabs) {
      tabs.replaceChildren(...pins.map((id) => tab(byId.get(id), nameOf(byId.get(id)))))
      previousTabs = tabsKey
    }
    strip.hidden = pins.length === 0
    for (const button of tabs.children)
      button.ariaCurrent = String(state.mode !== 'orca' && button.dataset.workspace === activeId)
    for (const entry of list.children) {
      const choice = entry.firstElementChild
      const pin = entry.lastElementChild
      const id = choice.dataset.select
      const pinned = pins.includes(id)
      choice.ariaCurrent = String(id === activeId)
      pin.ariaPressed = String(pinned)
      label(pin, t(pinned ? 'unpin' : 'pinHint') + ' · ' + nameOf(byId.get(id)))
    }
    $('pin-hint').hidden = !items.length
    $('workspace-open').hidden = items.length > 0 || status === 'loading'
    message.hidden = items.length > 0
    if (!items.length)
      message.textContent = t(
        {
          loading: 'workspaceLoading',
          signedOut: 'workspaceSignedOut',
          unavailable: 'workspaceUnavailable',
          ready: 'workspaceEmpty'
        }[status]
      )
    fit(opening)
    if (opening) {
      const initial = list.querySelector('[aria-current="true"]') || list.querySelector('button')
      if (initial) initial.focus()
      else if (!$('workspace-open').hidden) $('workspace-open').focus()
    }
  }
}
