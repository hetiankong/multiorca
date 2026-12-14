'use strict'
const $ = (id) => document.getElementById(id)
const request = window.multiOrca.request
const labels = {
  check: ['Check upstream', '检查上游版本'],
  checking: ['Checking GitHub…', '正在查询 GitHub…'],
  current: ['Up to date', '已是最新正式版'],
  unavailable: ['Check failed', '查询失败'],
  tray: ['Show Multica in the menu bar', '在菜单栏显示 Multica'],
  client: ['Client', '客户端'],
  idle: ['Idle', '空闲'],
  web: ['Web', '网页'],
  runtimeError: ['Runtime error', '运行时异常'],
  installing_cli: ['Preparing', '准备中'],
  stopping: ['Stopping', '停止中'],
  disabled: ['Disabled', '未启用'],
  split: ['Split', '分屏'],
  workspaces: ['Multica workspaces', 'Multica 工作区'],
  pinHint: ['Pin to top', '固定到顶部'],
  unpin: ['Unpin from top', '取消固定'],
  more: ['More pinned workspaces', '更多已固定的工作区'],
  workspaceLoading: ['Loading workspaces…', '正在加载工作区…'],
  workspaceEmpty: ['No workspaces yet.', '还没有工作区。'],
  workspaceSignedOut: ['Sign in to Multica to pin workspaces.', '登录 Multica 后即可固定工作区。'],
  workspaceUnavailable: ['Could not load workspaces.', '无法加载工作区。'],
  pinFailed: ['Could not save this change.', '无法保存固定设置。'],
  openMultica: ['Open Multica', '打开 Multica'],
  manage: ['Local runtime', '本地运行时'],
  reload: ['Reload Multica', '重新加载 Multica'],
  project: ['Releases ↗', '发布版本 ↗'],
  server: ['Multica connection', 'Multica 连接'],
  save: ['Save connection', '保存连接'],
  reset: ['Use Desktop defaults', '恢复桌面版配置'],
  hint: [
    'Use HTTPS or loopback. Changes take effect on the next launch.',
    '仅支持 HTTPS 或本机回环地址。重新启动后生效。'
  ],
  error: ['Multica could not load', 'Multica 加载失败'],
  retry: ['Retry', '重试'],
  ready: ['Runtime', '运行时'],
  running: ['Running', '运行中'],
  stopped: ['Stopped', '已停止'],
  starting: ['Starting', '启动中'],
  busy: ['Working', '工作中'],
  personal: ['MultiOrca override', '使用 MultiOrca 独立配置'],
  desktop: ['Using Multica Desktop settings', '使用 Multica Desktop 配置'],
  cloud: ['Using Multica Cloud', '使用 Multica Cloud'],
  saved: ['Saved. Restart to apply.', '已保存，重启后生效。'],
  invalid: ['Check the connection URLs.', '请检查连接地址。'],
  invalidConfig: [
    'Invalid settings. Save a valid connection to continue.',
    '连接配置无效，请保存正确的连接。'
  ]
}
let zh = navigator.language.startsWith('zh')
const t = (name) => (labels[name] || labels.ready)[zh ? 1 : 0]
const renderWorkspaces = workspaceSwitcher($, t, request)
function render(s) {
  zh = s.zh
  document.documentElement.lang = zh ? 'zh-CN' : 'en'
  document.querySelectorAll('[data-i]').forEach((el) => {
    el.textContent = t(el.dataset.i)
  })
  document.body.dataset.mode = s.mode
  document.body.dataset.state = s.status
  document.querySelectorAll('button[data-mode]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.mode === s.mode))
  })
  $('unread').hidden = !s.count
  $('unread').textContent = s.count > 99 ? '99+' : String(s.count)
  $('ratio').hidden = s.mode !== 'split'
  $('ratio').value = String(Math.round(s.ratio * 100))
  const status = t(s.status === 'error' ? 'runtimeError' : s.status)
  $('status').textContent = 'Multica · ' + status
  $('orca-runtime').textContent = 'Orca · ' + (s.orcaPid ? 'PID ' + s.orcaPid : t('idle'))
  $('multi-runtime').textContent = 'Multica · ' + status
  $('tray').checked = s.tray
  $('tray').closest('label').hidden = s.client === 'web'
  $('manage').hidden = s.client === 'web'
  $('runtime').title = 'Multica · ' + t('manage')
  $('prefs').title = zh ? 'MultiOrca 设置' : 'MultiOrca settings'
  $('failure').hidden = !s.failed || s.mode === 'orca'
  if (s.panel && $('shade').hidden) {
    $('result').textContent = ''
    $('versions').textContent = s.versions
    $('client').value = s.client
    $('source').textContent = t(s.source)
    for (const input of document.querySelectorAll('input[type=url]'))
      input.value = s.config?.[input.name] || ''
  }
  $('shade').hidden = !s.panel
  renderWorkspaces(s)
}
$('check').onclick = async () => {
  const button = $('check')
  button.disabled = true
  $('release-info').textContent = t('checking')
  try {
    const entries = await request('check')
    $('release-info').textContent =
      entries
        .map(
          ({ name, installed, latest }) =>
            name +
            ' · ' +
            (!latest
              ? t('unavailable')
              : latest === installed
                ? t('current')
                : installed + ' → ' + latest)
        )
        .join('   /   ') || t('unavailable')
  } catch {
    $('release-info').textContent = t('unavailable')
  } finally {
    button.disabled = false
  }
}
for (const button of document.querySelectorAll('button[data-mode]'))
  button.onclick = () => request('mode', button.dataset.mode)
$('ratio').oninput = () => request('ratio', Number($('ratio').value) / 100)
$('ratio').ondblclick = () => request('ratio', 0.5)
for (const action of ['prefs', 'close', 'manage', 'reload', 'project', 'retry'])
  $(action).onclick = () => request(action)
$('tray').onchange = () => request('tray', $('tray').checked)
$('runtime').onclick = () => request('manage')
$('shade').onclick = (event) => {
  if (event.target === $('shade')) request('close')
}
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') request('close')
  if (event.key === 'Tab' && !$('shade').hidden) {
    const controls = $('shade').querySelectorAll('button:not([hidden]),input,select')
    if (event.shiftKey && document.activeElement === controls[0]) {
      event.preventDefault()
      controls[controls.length - 1].focus()
    } else if (!event.shiftKey && document.activeElement === controls[controls.length - 1]) {
      event.preventDefault()
      controls[0].focus()
    }
  }
})
async function save(values) {
  const output = await request('save', values)
  $('result').textContent = t(output.ok ? 'saved' : 'invalid')
  if (output.ok) {
    $('source').textContent = t(output.source)
    $('client').value = output.client || 'desktop'
    for (const input of document.querySelectorAll('input[type=url]'))
      input.value = output.config?.[input.name] || ''
  }
}
document.querySelector('form').onsubmit = (event) => {
  event.preventDefault()
  save(Object.fromEntries(new FormData(event.target)))
}
$('reset').onclick = () => save(null)
window.multiOrca.listen(render)
request('state').then(render)
