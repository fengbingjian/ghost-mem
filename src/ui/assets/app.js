'use strict'

const navigation = [
  [null, [['overview', '概览', 'overview']]],
  ['记忆中心', [
    ['memories', '记忆库', 'memory'], ['search-test', '搜索测试', 'search'], ['review', '待审核', 'review'],
    ['maintenance', '记忆整理', 'refresh'], ['imports', '批量导入', 'folder'], ['templates', '公共模板', 'template'], ['sessions', '对话归档', 'chat'],
  ]],
  ['工作区', [['projects', '项目目录', 'folder'], ['groups', '项目分组', 'group']]],
  ['系统', [['agents', 'Agent 接入', 'terminal'], ['settings', '系统设置', 'settings']]],
]
const sections = Object.fromEntries(navigation.flatMap(([section, items]) =>
  items.map(([id, title, symbol]) => [id, { section, title, symbol }])))
const state = { creds: null, route: { view: 'overview' }, pending: 0, filters: {}, sessionProject: '' }
const glyphs = {
  ghost: 'M4 19v-7a8 8 0 1 1 16 0v7l-4-2-4 3-4-3-4 2ZM9 11h.01M15 11h.01',
  overview: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  memory: 'M4 5a2 2 0 0 1 2-2h14v18H6a2 2 0 0 1-2-2V5Zm0 12a2 2 0 0 1 2-2h14M8 7h8m-8 4h5',
  chat: 'M20 11.5a7.5 7.5 0 0 1-7.5 7.5H4l1.7-3.5a7.5 7.5 0 1 1 14.3-4ZM9 11h7m-7 4h4',
  review: 'M9 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3M9 3h6v4H9zM8 14l2.5 2.5L16 11',
  group: 'M12 3 3 8l9 5 9-5-9-5ZM3 12l9 5 9-5M3 16l9 5 9-5',
  template: 'M8 4h12v13H8zM4 8v13h12M11 8h6m-6 4h4',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
  terminal: 'M3 5h18v14H3zM7 9l3 3-3 3m6 0h4',
  settings: 'M4 7h16M4 17h16M8 4v6m8 4v6',
  machine: 'M3 4h18v13H3zM8 21h8m-4-4v4',
  moon: 'M20 14a8.4 8.4 0 0 1-10-10 8.5 8.5 0 1 0 10 10Z',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 1 0 0-8Zm0-5v2m0 14v2M3 12h2m14 0h2M6 6l1.4 1.4m9.2 9.2L18 18m0-12-1.4 1.4m-9.2 9.2L6 18',
  logout: 'M10 4H5v16h5m4-12 4 4-4 4m-5-4h9',
  menu: 'M4 6h16M4 12h16M4 18h16',
  right: 'm9 18 6-6-6-6',
  left: 'm15 18-6-6 6-6',
  back: 'm11 18-6-6 6-6m-6 6h14',
  close: 'm6 6 12 12M18 6 6 18',
  plus: 'M12 5v14M5 12h14',
  refresh: 'M20 8a8 8 0 0 0-14-2L4 8m0-5v5h5m-5 8a8 8 0 0 0 14 2l2-2m0 5v-5h-5',
  queue: 'M3 12l3-7h12l3 7v7H3Zm0 0h6l1 3h4l1-3h6',
  heart: 'M3 12h4l2-6 4 12 2-6h6',
  backup: 'M4 7h16v13H4zm-1-4h18v4H3zm6 9h6',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm5 12 4 4',
  file: 'M6 3h8l4 4v14H6Zm8 0v5h4M9 12h6m-6 4h6',
  link: 'M10 13a4 4 0 0 0 5.7 0l4.1-4.1a4 4 0 0 0-5.7-5.7L12 5.3m2 5.7a4 4 0 0 0-5.7 0l-4.1 4.1a4 4 0 0 0 5.7 5.7l2.1-2.1',
  edit: 'm4 16-1 5 5-1L20 8l-4-4L4 16Zm10-10 4 4',
  copy: 'M9 9h11v12H9zM15 9V3H4v12h5',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5m4-5v5',
  info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 8v5m0-8h.01',
  user: 'M12 4a4 4 0 1 0 0 8 4 4 0 1 0 0-8ZM5 20v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2',
  bot: 'M5 8h14v11H5zM12 4v4M3 12v4m18-4v4M9 13h.01M15 13h.01',
  bolt: 'm14 3-9 11h6l-1 7 9-11h-6l1-7Z',
  sparkle: 'm12 2 2.4 7.6L22 12l-7.6 2.4L12 22l-2.4-7.6L2 12l7.6-2.4L12 2Z',
  shield: 'M12 3 4 6v6c0 4 3 7 8 9 5-2 8-5 8-9V6l-8-3Zm-3 9 2 2 4-4',
  check: 'm5 12 4 4L19 6',
  download: 'M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4',
  upload: 'M12 15V3m-4 4 4-4 4 4M4 16v4h16v-4',
  filter: 'M4 6h16M7 12h10m-7 6h4',
  diagonal: 'M7 17 17 7M7 7h10v10',
  code: 'm8 6-6 6 6 6m8-12 6 6-6 6m-3-15-2 18',
}

function h(tag, attrs, ...children) {
  const el = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue
    if (key === 'class') el.className = value
    else if (key === 'text') el.textContent = value
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value)
    else if (key === 'value') el.value = value
    else el.setAttribute(key, value === true ? '' : String(value))
  }
  for (const child of children.flat(Infinity)) {
    if (child != null && child !== false) el.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return el
}
function icon(name) {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  for (const [key, value] of Object.entries({ viewBox: '0 0 24 24', width: '16', height: '16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.65', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', class: 'icon', 'aria-hidden': 'true' })) svg.setAttribute(key, value)
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', glyphs[name])
  svg.append(path)
  return svg
}
const $ = (id) => document.getElementById(id)
const tile = (name, kind = '') => h('span', { class: `tile ${kind}` }, icon(name))
const badge = (label, kind = '') => h('span', { class: `badge ${kind}` }, h('span', { class: 'ellipsis', text: label, title: label }))
const actions = (...children) => h('div', { class: 'actions' }, children)
const field = (label, control) => h('label', { class: 'field' }, h('span', { text: label }), control)
function shortPath(path) {
  if (!/^(?:[A-Za-z]:[/\\]|[~/])/.test(path)) return path
  const normalized = path.replaceAll('\\', '/')
  const home = /^(?:\/(?:Users|home)\/[^/]+|[A-Za-z]:\/Users\/[^/]+|\/(?:private\/)?tmp\/[^/]+\/home)(?=\/|$)/i
  const display = normalized.replace(home, '~')
  if (display.length <= 36) return display
  const parts = display.split('/')
  if (parts.length < 4) return display
  const suffix = parts.slice(-2).join('/')
  return display.startsWith('~/') ? `~/…/${suffix}` : `.../${suffix}`
}
function pathLabel(path) {
  if (!path) return h('span', { class: 'muted', text: '—' })
  return h('code', { class: 'path', title: path, text: shortPath(path) })
}
const notice = (message, kind = '') => h('div', { class: `notice ${kind}`, role: kind === 'error' ? 'alert' : undefined }, icon('info'), h('span', { text: message }))
const prose = (content) => h('div', { class: 'prose', text: content || '—' })
const num = new Intl.NumberFormat('zh-CN')
const date = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const fmt = (value) => value && !Number.isNaN(Date.parse(value)) ? date.format(new Date(value)) : '—'
const dateLabel = (value) => h('time', { class: 'time', datetime: value || undefined, text: fmt(value) })
const shortId = (id) => id ? String(id).slice(0, 8) : '—'
const endpoint = (base, id, tail = '') => `/api/${base}/${encodeURIComponent(id)}${tail}`
function query(path, params) {
  const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value))
  return `${path}${search.size ? `?${search}` : ''}`
}
function button(label, onclick, kind = '', symbol, attrs) {
  return h('button', { type: 'button', class: kind, onclick, ...attrs }, symbol && icon(symbol), label)
}
function iconButton(label, name, onclick) {
  return button('', onclick, 'ghost icon-button', name, { 'aria-label': label, title: label })
}
function select(items, value, attrs) {
  const el = h('select', attrs, items.map(([id, label]) => h('option', { value: id, text: label })))
  if (items.some(([id]) => id === value)) el.value = value
  return el
}
function toast(message) {
  const el = $('toast')
  el.textContent = message
  el.classList.add('show')
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => el.classList.remove('show'), 4200)
}
function responseError(error) {
  const message = error.status === 409 ? '数据已发生变化，请重新加载后再试。' : error.message
  return `${error.context || ''}${message}`
}
function writeToast(result, label) {
  toast(result.projectionConflicts?.length ? `${label}，有 ${result.projectionConflicts.length} 个投影冲突。` : label)
}
async function api(path, { method = 'GET', body, raw = false } = {}) {
  if (!state.creds) throw Error('请重新认证')
  const headers = {}
  if (state.creds.sessionProof) headers['X-GhostMem-Session'] = state.creds.sessionProof
  if (method !== 'GET') {
    if (state.creds.csrfToken) headers['X-GhostMem-CSRF'] = state.creds.csrfToken
    headers['Content-Type'] = 'application/json'
  }
  const response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  if (response.ok && raw) return response
  const data = response.headers.get('content-type')?.includes('json') ? await response.json() : await response.text()
  if (!response.ok) {
    if (response.status === 401) showReauth()
    throw Object.assign(Error(data.error || String(data)), { status: response.status, report: data.report })
  }
  return data
}
const write = (path, method, body) => api(path, { method, body })

const dialogs = []
function openDialog(title, kind = 'modal') {
  const dialog = h('dialog', { class: `dialog ${kind}`, 'aria-label': title })
  const body = h('div', { class: 'dialog-body stack' })
  const foot = h('div', { class: 'dialog-foot', hidden: true })
  const heading = h('h2', { text: title })
  const close = () => closeDialog(dialog)
  const closeButton = iconButton('关闭', 'close', close)
  dialog.append(h('div', { class: 'dialog-head' }, heading, closeButton), body, foot)
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); close() })
  let pressedBackdrop = false
  dialog.addEventListener('pointerdown', (event) => { pressedBackdrop = event.target === dialog })
  dialog.addEventListener('click', (event) => { if (pressedBackdrop && event.target === dialog) close() })
  dialogs.push({ dialog, opener: document.activeElement })
  document.body.append(dialog)
  dialog.showModal()
  return {
    dialog, body, foot, close, closeButton,
    setTitle(label) { heading.textContent = label; dialog.setAttribute('aria-label', label) },
    setActions(...items) { foot.replaceChildren(...items); foot.hidden = !items.length },
  }
}
function closeDialog(dialog) {
  const index = dialogs.findIndex((item) => item.dialog === dialog)
  if (index < 0) return
  const [{ opener }] = dialogs.splice(index, 1)
  dialog.close()
  dialog.remove()
  if (opener?.isConnected) opener.focus({ preventScroll: true })
  else (dialogs.at(-1)?.dialog.querySelector('button') || $('main')).focus({ preventScroll: true })
}
function closeDialogs() {
  while (dialogs.length) closeDialog(dialogs.at(-1).dialog)
}
function errorWithReload(error, reload) {
  return [notice(responseError(error), 'error'), error.status === 409 && reload && actions(button('重新加载', reload, '', 'refresh'))]
}
function modalForm(title, fields, submitLabel, submit, { danger = false, reload, done } = {}) {
  const modal = openDialog(title)
  const message = h('div', { class: 'stack', hidden: true })
  const submitBtn = h('button', { type: 'submit', class: danger ? 'danger' : 'primary', text: submitLabel })
  const form = h('form', { class: 'dialog-form', onsubmit: async (event) => {
    event.preventDefault()
    if (submitBtn.disabled) return
    submitBtn.disabled = true
    message.hidden = true
    try {
      const result = await submit()
      modal.close()
      done?.(result)
    } catch (error) {
      if (!modal.dialog.open) return
      message.replaceChildren(...errorWithReload(error, reload && (() => { modal.close(); reload() })).filter(Boolean))
      message.hidden = false
      message.scrollIntoView({ block: 'nearest' })
    } finally {
      submitBtn.disabled = false
    }
  } })
  modal.body.append(fields, message)
  modal.setActions(button('取消', modal.close), submitBtn)
  form.append(modal.body, modal.foot)
  modal.dialog.append(form)
  modal.body.querySelector('input:not(:disabled), select:not(:disabled), textarea')?.focus()
  return modal
}
function confirm(title, message, submitLabel, submit, options) {
  const description = typeof message === 'string' ? h('p', { class: 'dialog-intro', text: message }) : message
  return modalForm(title, description, submitLabel, submit, { danger: true, ...options })
}
async function copy(value, status = '已复制') {
  try {
    await navigator.clipboard.writeText(value)
    const active = dialogs.at(-1)?.dialog
    if (!active) { toast(status); return }
    let message = active.querySelector('.copy-status')
    if (!message) {
      message = h('p', { class: 'copy-status muted', role: 'status' })
      active.querySelector('.dialog-head').append(message)
    }
    message.textContent = status
  } catch {
    const modal = openDialog('复制文本')
    const text = h('textarea', { readonly: true, value, 'aria-label': '待复制文本' })
    modal.body.append(h('p', { class: 'dialog-intro', text: '请使用浏览器的复制快捷键复制已选中的文本。' }), text)
    modal.setActions(button('关闭', modal.close))
    text.focus()
    text.select()
  }
}

let renderVersion = 0
let pendingVersion = 0
function updateMachine(machine) {
  $('machine-badge').replaceChildren(tile('machine', 'small neutral'), h('div', { class: 'ellipsis' },
    h('strong', { class: 'ellipsis', text: machine.label || '本机', title: machine.label }), h('small', { text: '当前设备' })))
}
function showReauth() {
  state.closeAdvisories?.()
  state.creds = null
  renderVersion++
  clearLoadingIndicator()
  closeDialogs()
  $('nav').replaceChildren()
  $('breadcrumbs').replaceChildren()
  $('sidebar-foot').hidden = true
  $('connection').hidden = true
  $('main').setAttribute('aria-busy', 'false')
  $('main').replaceChildren(pageHead('需要重新认证', '请从终端重新打开 GhostMem 启动地址。'),
    h('section', { class: 'panel panel-body stack' },
      h('p', { text: '页面刷新或认证过期后，请在终端重新运行 ghostmem ui，再打开带有一次性令牌的地址。' })))
}
async function bootstrap() {
  const match = /^#token=(.+)$/.exec(location.hash)
  if (!match) {
    try {
      const response = await fetch('/api/session')
      if (!response.ok) { showReauth(); return }
      const data = await response.json()
      if (!data.authDisabled) { showReauth(); return }
      const session = await fetch('/api/auth/session')
      if (!session.ok) { showReauth(); return }
      state.creds = { authDisabled: true, sessionProof: '', csrfToken: (await session.json()).csrf }
      state.route = parseRouteHash(location.hash)
      syncRouteHash(state.route, true)
      document.querySelector('.brand-version').textContent = 'v' + data.version
    updateMachine(data.machine)
      $('sidebar-foot').hidden = false
      $('connection').hidden = false
      $('logout').hidden = true
      renderNav()
      void renderScreen()
      void refreshPending()
      return
    } catch { showReauth(); return }
  }
  history.replaceState(null, '', '/')
  try {
    const response = await fetch('/api/auth/bootstrap', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: decodeURIComponent(match[1]) }),
    })
    const data = await response.json()
    if (!response.ok) throw Error(data.error || '认证失败')
    state.creds = { authDisabled: Boolean(data.authDisabled), sessionProof: data.sessionProof || '', csrfToken: data.csrfToken || '' }
    document.querySelector('.brand-version').textContent = 'v' + data.version
    updateMachine(data.machine)
    $('sidebar-foot').hidden = false
    $('connection').hidden = false
    $('logout').hidden = Boolean(data.authDisabled)
    renderNav()
    void renderScreen()
    void refreshPending()
  } catch (error) { showReauth(); toast(error.message) }
}
function renderNav() {
  const makeItem = ([id, , name]) => button('', () => {
    if (id === 'maintenance') state.maintenanceProjectId = ''
    if (id === 'imports') state.importPreset = null
    go(id)
  }, '', name, {
    class: state.route.view === id ? 'active' : '', 'aria-current': state.route.view === id ? 'page' : undefined, 'data-view': id,
  })
  $('nav').replaceChildren(...navigation.map(([section, items]) => h('div', { class: 'nav-section' },
    section && h('div', { class: 'nav-label', text: section }), items.map((item) => {
      const el = makeItem(item)
      el.append(h('span', { text: item[1] }))
      if (item[0] === 'review') el.append(h('span', { id: 'nav-count', class: 'nav-count', text: state.pending, hidden: !state.pending }))
      return el
    }))))
}
function setPending(count) {
  state.pending = count
  const countEl = $('nav-count')
  if (countEl) { countEl.textContent = count; countEl.hidden = !count }
}
async function refreshPending() {
  const version = ++pendingVersion
  try {
    const data = await api('/api/candidates')
    if (state.creds && version === pendingVersion) setPending(data.candidates.length)
  } catch { /* A temporary failure leaves the last known count visible. */ }
}
function setMenu(open) {
  document.querySelector('.sidebar').classList.toggle('is-open', open)
  $('menu-toggle').setAttribute('aria-expanded', String(open))
}
function routeHash({ view, id, tab }) {
  const parts = [view || 'overview']
  if (id) {
    parts.push(encodeURIComponent(id))
    if (tab) parts.push(encodeURIComponent(tab))
  }
  return `#/${parts.join('/')}`
}
function parseRouteHash(hash = location.hash) {
  if (!hash || !hash.startsWith('#/')) return { view: 'overview' }
  const parts = hash.slice(2).split('/').filter(Boolean).map((part) => {
    try { return decodeURIComponent(part) } catch { return '' }
  })
  const view = parts[0]
  if (!view || !Object.hasOwn(sections, view)) return { view: 'overview' }
  const id = parts[1] || undefined
  const tab = id && parts[2] ? parts[2] : undefined
  return { view, id, tab }
}
function syncRouteHash(route, replace = false) {
  const next = routeHash(route)
  if (location.hash === next) return
  if (replace) history.replaceState(null, '', next)
  else history.pushState(null, '', next)
}
function go(view, id, tab, options = {}) {
  const changedContext = state.route.view !== view || state.route.id !== id
  closeDialogs()
  state.route = { view, id, tab }
  if (!options.fromHash) syncRouteHash(state.route, Boolean(options.replace))
  setMenu(false)
  renderNav()
  void renderScreen({ focus: true })
  if (changedContext) window.scrollTo(0, 0)
}
function breadcrumbs(route, detail) {
  const section = sections[route.view]
  const trail = section.section
    ? [h('span', { text: section.section }), icon('right')]
    : []
  $('breadcrumbs').replaceChildren(...trail,
    h('span', { text: section.title, 'aria-current': detail ? undefined : 'page' }),
    ...(detail ? [icon('right'), h('span', { class: 'ellipsis', title: detail, text: detail, 'aria-current': 'page' })] : []))
}
function pageHead(title, description, controls = [], back) {
  return h('header', {}, back && button(back[0], back[1], 'ghost back button', 'back'),
    h('div', { class: 'page-head' }, h('div', {}, h('h1', { text: title }), description && h('p', { text: description })),
      controls.length > 0 && actions(controls)))
}
function panelHead(title, description, controls) {
  return h('div', { class: 'panel-head' }, h('div', {}, h('h2', { text: title }), description && h('p', { text: description })), controls)
}
function empty(symbol, title, message) {
  return h('div', { class: 'empty' }, tile(symbol, 'neutral'), h('strong', { text: title }), message && h('p', { text: message }))
}
const panel = (...children) => h('section', { class: 'panel' }, children)
const resultPage = (nodes, detail, commit) => ({ nodes, detail, commit })
let loadingIndicator = null
let loadingIndicatorTimer = 0
function clearLoadingIndicator() {
  clearTimeout(loadingIndicatorTimer)
  loadingIndicatorTimer = 0
  loadingIndicator?.remove()
  loadingIndicator = null
}
async function renderScreen({ focus = false } = {}) {
  if (!state.creds) return
  clearLoadingIndicator()
  state.closeAdvisories?.()
  const version = ++renderVersion
  const route = state.route
  const main = $('main')
  const title = sections[route.view].title
  const firstLoad = main.childElementCount === 0
  main.setAttribute('aria-busy', 'true')
  if (firstLoad) main.replaceChildren(pageHead(title), h('p', { class: 'page-loading', role: 'status', text: '正在加载…' }))
  else loadingIndicatorTimer = setTimeout(() => {
    if (version !== renderVersion || main.getAttribute('aria-busy') !== 'true') return
    loadingIndicator = h('div', { class: 'loading-pill', role: 'status', 'aria-live': 'polite' }, icon('refresh'), '正在加载…')
    document.body.append(loadingIndicator)
  }, 220)
  try {
    const { nodes, detail, commit } = await pages[route.view](route)
    if (version !== renderVersion) return
    breadcrumbs(route, detail)
    main.replaceChildren(...nodes)
    commit?.()
  } catch (error) {
    if (version !== renderVersion) return
    breadcrumbs(route)
    main.replaceChildren(pageHead(title, '', [], route.id && ['返回列表', () => go(route.view)]),
      notice(responseError(error), 'error'), actions(button('重新加载', () => renderScreen(), '', 'refresh')))
  } finally {
    if (version === renderVersion) {
      clearLoadingIndicator()
      main.setAttribute('aria-busy', 'false')
      if (focus) main.focus({ preventScroll: true })
    }
  }
}
const refresh = (route) => { if (state.route === route) void renderScreen() }
function reloadOnConflict(route) { return () => refresh(route) }
async function runAction(event, task, onDone, onError = (error) => toast(responseError(error))) {
  const trigger = event.currentTarget
  if (trigger.disabled) return
  trigger.disabled = true
  try {
    const result = await task()
    onDone?.(result)
  } catch (error) { onError(error) } finally { trigger.disabled = false }
}

function directory(data) {
  const byProject = new Map(data.projects.map((p) => [p.id, p]))
  const byGroup = new Map(data.groups.map((g) => [g.id, g]))
  const byBinding = new Map(data.projects.flatMap((p) => p.bindings.map((b) => [b.id, b])))
  const templates = data.templates || []
  const byTemplate = new Map(templates.map((template) => [template.id, template]))
  return {
    ...data, templates, scopesTemplates: data.scopesTemplates || [], byProject, byGroup, byBinding, byTemplate,
    projectName: (id) => byProject.get(id)?.name || shortId(id),
    groupName: (id) => byGroup.get(id)?.name || shortId(id),
    templateName: (id) => byTemplate.get(id)?.name || shortId(id),
    members: (id) => data.projects.filter((p) => p.groups.includes(id)),
  }
}
const loadDirectory = async () => directory(await api('/api/groups'))
const scopeTypeLabels = [['project', '项目'], ['group', '分组'], ['global', '全局']]
const templateScope = ['template', '公共模板']
const moveScopeLabels = [['global', '全局'], ['group', '分组级'], ['project', '项目级']]
const referenceTargetLabels = [['global', '全局'], ['group', '分组级'], ['project', '项目级']]
const tierLabels = [['core', '核心 L1'], ['episodic', '情景 L2']]
const localityLabels = [['portable', '便携'], ['machine', '本机']]
const memoryStates = { active: '生效', candidate: '待审核', superseded: '已修订', archived: '已归档', rejected: '已拒绝' }
const memorySourceLabels = [['manual', '手动'], ['mcp', 'MCP 写入'], ['heuristic', '自动提取'], ['import', '导入']]
const memorySourceKinds = { manual: 'accent', mcp: 'ok', heuristic: 'warn', import: '' }
const approvedByLabels = [['human', '人工审核'], ['user_explicit', '对话明确确认'], ['agent_auto', 'AI 自主写入']]
const originFilters = [['', '全部'], ['manual', '手动'], ['auto', '自动']]
const originHints = {
  '': '查看全部来源的记忆。',
  manual: '用户在 GhostMem 中主动设定或编辑的记忆。',
  auto: 'Agent MCP 写入与自动提取的记忆。',
}
const gitModes = [['full', '完整模式'], ['projection-only', '仅投影'], ['mcp-only', '仅 MCP']]
const sourceNames = { 'claude-code': 'Claude Code', 'gemini-cli': 'Gemini CLI', 'codex-cli': 'Codex CLI' }
const roleNames = { user: '用户', assistant: '助手', system: '系统', tool_summary: '工具摘要' }
const provenanceNames = { unknown: '来源未记录', user_explicit: '用户输入', assistant_text: '助手回复', tool_summary: '工具摘要', ghostmem_injected: '记忆注入', memory_file_read: '读取记忆文件', mcp_memory_result: 'MCP 记忆结果' }
const labelFor = (pairs, value) => pairs.find(([id]) => id === value)?.[1] || value || '—'
function scopeName(memory, dirs) {
  if (memory.scope_type === 'global') return '全局'
  if (memory.scope_type === 'group') return dirs.groupName(memory.scope_id)
  if (memory.scope_type === 'template') return dirs.templateName(memory.scope_id)
  return dirs.projectName(memory.scope_id)
}
function scopeOwnerOptions(dirs, type) {
  if (type === 'global') return [['global', '全局']]
  const owners = { group: dirs.groups, project: dirs.projects, template: dirs.templates }[type]
  return owners.map(({ id, name }) => [id, name])
}
function setScopeOwner(owner, dirs, type, selected) {
  const options = scopeOwnerOptions(dirs, type)
  owner.replaceChildren(...options.map(([value, label]) => h('option', { value, text: label })))
  if (options.some(([id]) => id === selected)) owner.value = selected
}
const localityBadge = (locality) => badge(labelFor(localityLabels, locality), locality === 'machine' ? 'accent' : '')
const sourceBadge = (source) => badge(labelFor(memorySourceLabels, source), memorySourceKinds[source] || '')
const memoryBadge = (status) => badge(memoryStates[status] || '未知', `${status === 'active' ? 'ok' : status === 'candidate' ? 'warn' : ''} badge-dot`)
const projectionLabels = { applied: ['已同步', 'ok'], pending: ['待同步', 'warn'], degraded: ['部分可用', 'warn'], conflict: ['有冲突', 'error'], cleaned: ['已清理', ''], missing: ['未同步', ''], disabled: ['无需投影', ''], unlinked: ['未绑定', ''] }
function bindingStatus(binding, projection) {
  if (!binding) return 'unlinked'
  if (projection?.status === 'conflict') return 'conflict'
  return binding.git_mode === 'mcp-only' ? 'disabled' : projection?.status || 'missing'
}
function projectionBadge(status) {
  const [label, kind] = projectionLabels[status] || ['未知', '']
  return badge(label, `${kind} badge-dot`)
}
function reachableRow(open, cells) {
  return { cells, open }
}
function textLink(label, open) {
  return h('button', { type: 'button', class: 'text-button', onclick: open }, h('span', { class: 'ellipsis', text: label, title: label }))
}
function table(columns, rows) {
  return h('table', { class: 'table', role: 'table' },
    h('colgroup', {}, columns.map(([, width]) => h('col', { class: width ? `col-${width}` : undefined }))),
    h('thead', { role: 'rowgroup' }, h('tr', { role: 'row' }, columns.map(([label, , kind]) => h('th', { scope: 'col', role: 'columnheader', class: kind, text: label })))),
    h('tbody', { role: 'rowgroup' }, rows.map((row) => h('tr', {
      role: 'row', class: row.open ? 'clickable' : '', onclick: row.open && ((event) => {
        if (!event.target.closest('button, a, input, select') && !window.getSelection()?.toString()) row.open()
      }),
    }, (row.cells || row).map((cell, i) => h('td', { role: 'cell', 'data-label': columns[i][0], class: columns[i][2] }, cell))))))
}
function tabs(items, active, change) {
  const nav = h('div', { class: 'tabs', role: 'tablist', 'aria-label': '详情视图' })
  for (const [id, label, symbol] of items) {
    nav.append(button(label, () => change(id), 'ghost', symbol, {
      id: `tab-${id}`, role: 'tab', tabindex: active === id ? 0 : -1, 'data-tab': id,
      'aria-selected': String(active === id), 'aria-controls': 'detail-tab',
      onkeydown: (event) => {
        const index = items.findIndex(([item]) => item === id)
        const offsets = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: items.length - 1 }
        if (!Object.hasOwn(offsets, event.key)) return
        event.preventDefault()
        change(items[(offsets[event.key] + items.length) % items.length][0], true)
      },
    }))
  }
  return nav
}
function changeTab(route, tab, keyboard) {
  state.route = { ...route, tab }
  syncRouteHash(state.route, false)
  void renderScreen().then(() => { if (keyboard && state.route.tab === tab) $(`tab-${tab}`)?.focus() })
}
const tabPanel = (tab, ...children) => h('section', { id: 'detail-tab', role: 'tabpanel', 'aria-labelledby': `tab-${tab}`, class: 'stack' }, children)

const instructionModeName = (mode) => mode === 'project' ? '项目 AGENTS.md 模式' : '全局非侵入模式'
function stat(label, count, symbol, view, tone = '') {
  return h('button', { type: 'button', class: `stat ${tone}`, onclick: () => go(view) },
    h('span', { class: 'stat-top' }, tile(symbol, 'small'), icon('diagonal')),
    h('strong', { text: num.format(count) }), h('span', { class: 'stat-label', text: label }))
}
function infoModal(title, rows) {
  const modal = openDialog(title)
  modal.body.append(h('dl', { class: 'metadata' }, rows.map(([label, value]) =>
    h('div', {}, h('dt', { text: label }), h('dd', {}, value)))))
  modal.setActions(button('关闭', modal.close))
}
async function overviewPage(route) {
  const [data, dirs, { config }, { sessions }] = await Promise.all([
    api('/api/overview'), loadDirectory(), api('/api/config'), api('/api/sessions'),
  ])
  const doAction = (label, action, symbol) => button(label, (event) => runAction(event,
    () => write(`/api/actions/${action}`, 'POST', {}), (result) => {
      if (action === 'doctor') infoModal('健康检查通过', [['Node.js', result.node], ['SQLite', result.sqlite], ['全文索引', '正常'], ['数据库', '完整'], ['配置文件', pathLabel(result.config)]])
      else if (action === 'backup') infoModal('备份已创建', [['备份目录', pathLabel(result.dir)], ['清单文件', pathLabel(result.manifest)], ['复制', button('复制备份目录', () => copy(result.dir), '', 'copy')]])
      else {
        const conflicts = result.projections?.filter((item) => item.status === 'conflict').length || 0
        toast(conflicts ? `${label}已完成，有 ${conflicts} 个投影冲突。` : `${label}已完成`)
        refresh(route)
        void refreshPending()
      }
    }), 'ghost', symbol)
  const metrics = h('div', { class: 'stats', 'aria-label': '工作区指标' },
    stat('项目目录', data.projects, 'folder', 'projects'), stat('项目分组', data.groups, 'group', 'groups', 'cyan'),
    stat('生效记忆', data.memories, 'memory', 'memories'), stat('待审核', data.candidates, 'review', 'review', 'amber'),
    stat('本机会话', sessions.length, 'chat', 'sessions', 'cyan'))
  const rows = [...data.projections].sort((a, b) => dirs.projectName(a.project_id).localeCompare(dirs.projectName(b.project_id), 'zh-CN'))
    .map((item) => {
      const project = dirs.byProject.get(item.project_id)
      const binding = dirs.byBinding.get(item.binding_id)
      const open = () => go('projects', project.id)
      return [h('div', { class: 'identity' }, tile('folder', 'small neutral'), project ? textLink(project.name, open) : h('span', { text: dirs.projectName(item.project_id) })),
        pathLabel(binding?.path), projectionBadge(binding ? bindingStatus(binding, item) : item.status), dateLabel(item.updated_at),
        h('span', { class: 'ellipsis muted', title: item.last_error, text: item.last_error || '—' })]
    })
  const daemon = data.daemon.stopping ? ['正在停止', 'warning'] : data.daemon.running ? ['运行中', 'live'] : ['已停止', 'offline']
  const hero = h('section', { class: 'overview-hero', 'aria-label': '本机运行状态' },
    h('div', { class: 'hero-identity identity' }, tile('machine'), h('div', {},
      h('span', { class: 'kicker', text: '当前设备' }), h('strong', { class: 'ellipsis', title: data.machine.label, text: data.machine.label || '本机' }))),
    h('div', { class: 'hero-state' },
      h('span', { class: 'hero-status' }, h('span', { class: `status-dot ${daemon[1]}` }), `Daemon ${daemon[0]}`),
      h('span', { class: 'hero-status' }, icon('shield'), instructionModeName(config.integration.instruction_mode))),
    actions(button('新建记忆', () => memoryForm(route, dirs, { scopeType: 'global' }), 'primary', 'plus'), button('管理 Agent', () => go('agents'), '', 'terminal'),
      data.candidates > 0 && button('查看待审核', () => go('review'), '', 'review')))
  const jobLabels = { pending: '待处理', running: '运行中', done: '已完成', dead: '失败' }
  const jobs = new Map(data.jobs.map(({ status, count }) => [status, count]))
  const jobRow = (label, count) => h('div', {}, h('dt', { text: label }), h('dd', { text: num.format(count) }))
  const queue = h('section', { class: 'panel queue-panel' }, panelHead('队列与任务', null, tile('queue', 'small neutral')),
    h('dl', { class: 'job-list' }, jobRow('待消费事件', data.inbox), Object.entries(jobLabels).map(([status, label]) => jobRow(label, jobs.get(status) || 0))),
    actions(doAction('消费队列', 'flush', 'queue'), doAction('健康检查', 'doctor', 'heart'), doAction('创建备份', 'backup', 'backup')))
  return resultPage([
    pageHead('概览', '查看工作区、记忆和本机服务的运行状态。'), hero, metrics,
    h('div', { class: 'overview-grid' },
      panel(panelHead('投影同步状态', '各绑定目录的最近同步结果', doAction('同步投影', 'sync', 'refresh')), rows.length
        ? table([['项目', 23], ['绑定目录', 28], ['状态', 15], ['更新时间', 18], ['异常说明', 16]], rows)
        : empty('folder', '暂无投影记录', '链接项目目录后可查看同步结果。')), queue),
  ], undefined, () => { updateMachine(data.machine); setPending(data.candidates) })
}

async function groupPage(route) {
  const dirs = await loadDirectory()
  if (route.id) return groupDetail(route, dirs)
  const counts = await Promise.all(dirs.groups.map(async (group) => {
    const { memories } = await api(query('/api/memories', { scopeType: 'group', scopeId: group.id, tier: 'core', status: 'active' }))
    return memories.length
  }))
  const cards = dirs.groups.map((group, index) => {
    const open = () => go('groups', group.id)
    return h('article', { class: 'group-card', onclick: (event) => { if (!event.target.closest('button')) open() } },
      h('div', { class: 'group-card-head' }, h('div', { class: 'identity' }, tile('group'),
        h('div', { class: 'ellipsis' }, textLink(group.name, open), pathLabel(group.slug))), icon('right')),
      group.description.trim() && h('p', { class: 'group-card-description', text: group.description.trim() }),
      h('div', { class: 'group-card-foot' },
        h('span', {}, icon('folder'), h('strong', { text: num.format(dirs.members(group.id).length) }), '个成员项目'),
        h('span', {}, icon('memory'), h('strong', { text: `${counts[index] === 500 ? '≥' : ''}${num.format(counts[index])}` }), '条共享核心记忆')))
  })
  return resultPage([pageHead('项目分组', '把相关项目组织在一起，共享核心记忆。', [button('新建分组', () => groupForm(route, dirs), 'primary', 'plus')]),
    cards.length ? h('div', { class: 'group-grid' }, cards) : panel(empty('group', '还没有分组', '新建分组后即可添加成员项目。'))])
}
function groupForm(route, dirs, group) {
  const name = h('input', { required: true, maxlength: 120, value: group?.name, placeholder: '例如：产品研发' })
  const slug = h('input', { value: group?.slug, maxlength: 64, placeholder: '例如：product' })
  const description = h('textarea', { rows: 3, maxlength: 1000, value: group?.description,
    placeholder: '例如：frontend 与 mobile 调用 backend 的 /api/v1 接口' })
  modalForm(group ? '编辑分组' : '新建分组', h('div', { class: 'stack' }, field('分组名称', name),
    field(group ? '分组标识（slug）' : '分组标识（slug，可选）', slug), field('分组关系说明（可选）', description)),
  group ? '保存' : '创建分组', () => {
    if (!name.value.trim()) throw Error('请输入分组名称。')
    if (group && !slug.value.trim()) throw Error('请输入分组标识。')
    return write(group ? endpoint('groups', group.id) : '/api/groups', group ? 'PATCH' : 'POST', {
      name: name.value.trim(), slug: slug.value.trim() || undefined, description: description.value, expectedConfigHash: dirs.configHash,
    })
  }, { reload: reloadOnConflict(route), done: (result) => { writeToast(result, group ? '已保存分组' : '已创建分组'); refresh(route) } })
}
function groupMembership(group, action, projectId, expectedConfigHash) {
  return write(endpoint('groups', group.id, '/membership'), 'POST', { action, projectId, expectedConfigHash })
}
function addProjects(route, dirs, group) {
  const available = dirs.projects.filter((p) => !p.groups.includes(group.id))
  const choices = available.map((project) => {
    const input = h('input', { type: 'checkbox', value: project.id })
    return { input, row: h('label', { class: 'check-row' }, input, h('span', {}, h('strong', { text: project.name }),
      project.bindings[0] && pathLabel(project.bindings[0].path))) }
  })
  let hash = dirs.configHash
  let applied = 0
  modalForm('添加项目', h('div', { class: 'check-list' }, choices.map(({ row }) => row)), '添加到分组', async () => {
    const selected = choices.filter(({ input }) => input.checked && !input.disabled)
    if (!selected.length) throw Error('请至少选择一个项目。')
    let result
    try {
      for (const { input } of selected) {
        result = await groupMembership(group, 'add', input.value, hash)
        hash = result.configHash
        input.disabled = true
        applied++
      }
    } catch (error) {
      if (applied) {
        refresh(route)
        error.context = `已添加 ${applied} 个项目。`
      }
      throw error
    }
    return result
  }, { reload: reloadOnConflict(route), done: (result) => { writeToast(result, `已添加 ${applied} 个项目`); refresh(route) } })
}
async function groupDetail(route, dirs) {
  const group = dirs.byGroup.get(route.id)
  if (!group) return resultPage([pageHead('分组不存在', '', [], ['返回项目分组', () => go('groups')])])
  const members = dirs.members(group.id)
  const tab = route.tab || 'members'
  const removeGroup = () => confirm('删除分组', `删除「${group.name}」将移出该分组的 ${members.length} 个成员项目。项目及已有记忆会保留。`, '删除分组',
    () => write(endpoint('groups', group.id), 'DELETE', { expectedConfigHash: dirs.configHash }),
    { reload: reloadOnConflict(route), done: (result) => { writeToast(result, '已删除分组'); go('groups'); void refreshPending() } })
  let content
  if (tab === 'group-memory') {
    const { memories } = await api(query('/api/memories', { scopeType: 'group', scopeId: group.id, status: 'active' }))
    const add = button('新增组记忆', () => memoryForm(route, dirs, { scopeType: 'group', scopeId: group.id, lockScope: true }), 'primary', 'plus')
    content = [!members.length && notice('添加成员项目后，组内核心记忆将自动投影到成员项目。'), memoryList(memories, dirs, panelHead('组内记忆', '', add))]
  } else if (tab === 'files') {
    content = await projectionPreview({ groupId: group.id }, dirs, route)
  } else if (tab === 'templates') {
    content = scopeTemplateReferences(route, dirs, 'group', group)
  } else {
    const add = button('添加项目', () => addProjects(route, dirs, group), 'primary', 'plus', { disabled: members.length === dirs.projects.length })
    const rows = members.map((p) => [h('div', { class: 'identity' }, tile('folder', 'small neutral'), textLink(p.name, () => go('projects', p.id))),
      h('div', { class: 'relationship-description muted', text: p.description.trim() || '—' }),
      pathLabel(p.repo_identity),
      p.bindings.length ? h('div', { class: 'binding-paths' }, p.bindings.map((b) => pathLabel(b.path))) : h('span', { class: 'muted', text: '尚未链接目录' }),
      h('div', { class: 'actions member-actions' },
        button('编辑说明', () => projectForm(route, dirs, p, true), 'ghost', 'edit', { 'aria-label': `编辑说明：${p.name}` }),
        button('移出', () => confirm('移出项目', `确认将「${p.name}」从「${group.name}」中移出？`, '移出项目',
          () => groupMembership(group, 'remove', p.id, dirs.configHash),
          { reload: reloadOnConflict(route), done: (result) => { writeToast(result, '已移出项目'); refresh(route) } }), 'danger'))])
    content = [panel(panelHead('成员项目', `${num.format(members.length)} 个项目`, add), rows.length
      ? table([['项目', 17], ['职责说明', 28], ['仓库地址', 18], ['绑定目录', 20], ['操作', 17, 'cell-action']], rows)
      : empty('folder', '没有成员项目', '链接目录后，可在此选择要加入分组的项目。'))]
  }
  return resultPage([
    pageHead(group.name, `分组标识：${group.slug}`, [button('编辑分组', () => groupForm(route, dirs, group), '', 'edit'), button('删除分组', removeGroup, 'danger', 'trash')],
      ['返回项目分组', () => go('groups')]),
    h('p', { class: 'detail-description relationship-description muted',
      text: group.description.trim() || '可通过「编辑分组」补充组内项目的协作关系。' }),
    tabs([['members', '成员项目', 'folder'], ['group-memory', '组内记忆', 'memory'], ['files', '文件预览', 'file'], ['templates', '引用模板', 'template']], tab,
      (id, keyboard) => changeTab(route, id, keyboard)),
    tabPanel(tab, content),
  ], group.name)
}

function projectForm(route, dirs, project, descriptionOnly = false) {
  const name = descriptionOnly ? undefined : h('input', { required: true, maxlength: 120, value: project.name })
  const description = h('textarea', { rows: 3, maxlength: 1000, value: project.description,
    placeholder: '说明项目负责的功能，以及和其他项目的协作方式' })
  modalForm(descriptionOnly ? `编辑说明 · ${project.name}` : '编辑项目', h('div', { class: 'stack' },
    name && field('项目名称', name), field('职责说明（可选）', description)), '保存', () => {
    if (name && !name.value.trim()) throw Error('请输入项目名称。')
    return write(endpoint('projects', project.id), 'PATCH', {
      name: name?.value.trim(), description: description.value, expectedConfigHash: dirs.configHash,
    })
  }, { reload: reloadOnConflict(route), done: (result) => { writeToast(result, '已保存项目'); refresh(route) } })
}

function bindProject(route, dirs, roots, project) {
  const path = h('input', { required: true, placeholder: '/path/to/project', spellcheck: 'false' })
  const name = h('input', { value: project?.name, disabled: Boolean(project), placeholder: '默认使用目录名称' })
  const mode = select(gitModes, 'full')
  modalForm('链接目录', h('div', { class: 'stack' }, field('目录路径', path), field(project ? '所属项目' : '项目名称（可选）', name), field('Git 模式', mode),
    roots.length ? h('div', {}, h('p', { class: 'field-help', text: '允许链接的根目录' }), roots.map(pathLabel))
      : h('p', { class: 'field-help', text: '未配置允许链接的根目录。可在启动 GhostMem 时通过 --allow-root 指定。' })), '链接目录', () => {
    if (!path.value.trim()) throw Error('请输入目录路径。')
    return write('/api/projects', 'POST', { path: path.value.trim(), project: project?.id || name.value.trim() || undefined,
      mode: mode.value, expectedConfigHash: dirs.configHash })
  }, { reload: reloadOnConflict(route), done: (result) => { writeToast(result, '目录已链接'); refresh(route) } })
}
function projectionSummary(project, byId) {
  const statuses = new Set(project.bindings.map((binding) => bindingStatus(binding, byId.get(binding.id))))
  return ['conflict', 'degraded', 'pending', 'missing', 'applied', 'disabled'].find((status) => statuses.has(status)) || 'unlinked'
}
function groupBadges(project, dirs) {
  const groups = [...new Set(project.groups.map(dirs.groupName))]
  return groups.length ? h('div', { class: 'badge-row' }, groups.map((label) => badge(label, 'accent'))) : h('span', { class: 'muted', text: '—' })
}
async function projectsPage(route) {
  const [groups, projectData, overview] = await Promise.all([api('/api/groups'), api('/api/projects'), api('/api/overview')])
  const dirs = directory({ ...groups, ...projectData })
  const { allowRoots } = projectData
  const byId = new Map(overview.projections.map((item) => [item.binding_id, item]))
  if (route.id) return projectDetail(route, dirs, byId, allowRoots)
  const rows = dirs.projects.map((project) => {
    const open = () => go('projects', project.id)
    const modes = [...new Set(project.bindings.map((b) => labelFor(gitModes, b.git_mode)))]
    return reachableRow(open, [h('div', { class: 'identity' }, tile('folder', 'small neutral'),
      h('div', { class: 'project-name' }, textLink(project.name, open), project.auto_registered && badge('自动识别'))),
      h('div', { class: 'ellipsis' }, pathLabel(project.bindings[0]?.path), project.bindings.length > 1 && h('small', { class: 'muted', text: `共 ${project.bindings.length} 个绑定` })),
      h('span', { class: 'muted', text: modes.join('、') || '—' }), groupBadges(project, dirs),
      projectionBadge(projectionSummary(project, byId)), button('查看详情', open, 'ghost', 'right', { 'aria-label': `查看详情：${project.name}` })])
  })
  return resultPage([pageHead('项目目录', '查看本机已登记的项目、分组归属和投影状态。', [button('链接目录', () => bindProject(route, dirs, allowRoots), 'primary', 'plus')]),
    panel(rows.length ? table([['项目', 17], ['绑定目录', 28], ['Git 模式', 13], ['所属分组', 18], ['投影状态', 12], ['操作', 12, 'cell-action']], rows)
      : empty('folder', '还没有项目目录', '通过右上角的链接目录，添加第一个项目。'))])
}
const projectLinkHelp = '单向只读共享可移植核心记忆和当前机器的本机核心记忆。情景记忆、对话记录和间接引用均不会共享。'

function projectLinkPicker(route, dirs, project, incoming) {
  const exclusions = new Set([project.id, ...(incoming ? project.linked_by : project.linked_projects)])
  const filter = h('input', { type: 'search', placeholder: '搜索项目名或简介' })
  const candidates = dirs.projects.filter(({ id }) => !exclusions.has(id)).map((candidate) => {
    const input = h('input', { type: 'checkbox', value: candidate.id })
    const row = h('label', { class: 'link-picker-option' }, input, h('span', {},
      h('strong', { text: candidate.name }), candidate.description && h('small', { text: candidate.description }),
      h('small', { text: `${candidate.core_count} 条核心记忆 · ${candidate.topic_count} 个领域专题 · 本机 ${candidate.machine_count} 条` }),
      (incoming ? project.linked_projects : project.linked_by).includes(candidate.id) &&
        h('small', { class: 'muted', text: '添加后将形成两个方向的引用' })))
    return { input, row, candidate }
  })
  const noMatches = h('p', { class: 'muted', hidden: true, text: '没有匹配的项目。' })
  const list = h('div', { class: 'link-picker-list' }, candidates.map(({ row }) => row), noMatches)
  const selected = () => candidates.filter(({ input }) => input.checked).map(({ input }) => input.value)
  const modal = modalForm(incoming ? '链接给已有项目' : '选择已有项目', h('div', { class: 'stack' },
    h('p', { class: 'dialog-intro', text: incoming ? `以下项目将能读取「${project.name}」的核心记忆。` : `「${project.name}」将能读取所选项目的核心记忆。` }),
    field('搜索已有项目', filter), list), incoming ? '确认共享' : '添加引用', () => {
    if (!selected().length) throw Error('请至少选择一个项目。')
    return write(endpoint('projects', project.id, '/links'), 'POST', {
      targetIds: selected(), direction: incoming ? 'incoming' : 'outgoing', expectedConfigHash: dirs.configHash,
    })
  }, { reload: reloadOnConflict(route), done: (result) => { writeToast(result, incoming ? '已共享核心记忆' : '已添加项目引用'); refresh(route) } })
  const submit = modal.foot.querySelector('[type="submit"]')
  submit.disabled = true
  list.addEventListener('change', () => { submit.disabled = !selected().length })
  filter.addEventListener('input', () => {
    const query = filter.value.trim().toLocaleLowerCase()
    for (const { row, candidate } of candidates) row.hidden = !`${candidate.name} ${candidate.description}`.toLocaleLowerCase().includes(query)
    noMatches.hidden = candidates.some(({ row }) => !row.hidden)
  })
}

function projectLinkSections(route, dirs, project) {
  function section(incoming) {
    const ids = incoming ? project.linked_by : project.linked_projects
    const rows = ids.map((id) => {
      const other = dirs.byProject.get(id)
      const source = incoming ? other : project
      const target = incoming ? project : other
      const action = incoming ? '取消分享' : '取消引用'
      const remove = () => confirm(action, `移除「${source.name} → ${target.name}」的单向记忆引用？`, action,
        () => write(endpoint('projects', source.id, `/links/${encodeURIComponent(target.id)}`), 'DELETE', { expectedConfigHash: dirs.configHash }),
        { reload: reloadOnConflict(route), done: (result) => { writeToast(result, '已移除项目引用'); refresh(route) } })
      return h('article', { class: 'settings-row project-link-row' }, h('div', {},
        h('div', { class: 'badge-row' }, textLink(other.name, () => go('projects', other.id, 'links')), badge('单向只读', 'accent')),
        other.description && h('p', { text: other.description }),
        h('p', { text: `${target.core_count} 条核心记忆 · 本机 ${target.machine_count} 条` })),
        actions(button('查看预览', () => filePreviewModal(dirs, source.id, route, target.id), 'ghost', 'file'), button(action, remove, 'danger')))
    })
    return panel(panelHead(incoming ? `共享给已有项目（${ids.length}）` : `引用已有项目（${ids.length}）`,
      incoming ? '以下项目直接引用本项目的核心记忆。' : '当前项目可读取以下项目的核心记忆。',
      button(incoming ? '链接给已有项目' : '选择已有项目', () => projectLinkPicker(route, dirs, project, incoming), 'primary', 'plus',
        { disabled: ids.length >= dirs.projects.length - 1 })),
      rows.length ? h('div', { class: 'panel-body' }, rows) : empty('link', incoming ? '尚未共享给其他项目' : '尚未引用其他项目'))
  }
  return h('div', { class: 'section-stack' }, h('p', { class: 'muted', text: projectLinkHelp }), section(false), section(true))
}

async function projectDetail(route, dirs, byId, roots) {
  const project = dirs.byProject.get(route.id)
  if (!project) return resultPage([pageHead('项目不存在', '', [], ['返回项目目录', () => go('projects')])])
  const tab = route.tab || 'binding'
  let content
  if (tab === 'project-memory') {
    const { memories } = await api(query('/api/memories', { scopeType: 'project', scopeId: project.id, status: 'active' }))
    content = memoryList(memories, dirs, panelHead('项目记忆', '', button('新建记忆', () => memoryForm(route, dirs, { scopeType: 'project', scopeId: project.id, lockScope: true }), 'primary', 'plus')))
  } else if (tab === 'files') {
    content = await projectionPreview({ projectId: project.id }, dirs, route)
  } else if (tab === 'templates') {
    content = scopeTemplateReferences(route, dirs, 'project', project)
  } else if (tab === 'links') {
    content = projectLinkSections(route, dirs, project)
  } else {
    const bindings = project.bindings.map((binding) => {
      const projection = byId.get(binding.id)
      const unlink = () => confirm('解除链接', h('div', { class: 'stack' },
        h('p', { class: 'dialog-intro', text: `解除「${project.name}」与此目录的链接？已有项目记忆会保留。` }), pathLabel(binding.path)), '解除链接',
      () => write('/api/projects/unlink', 'POST', { bindingId: binding.id, expectedConfigHash: dirs.configHash }),
      { reload: reloadOnConflict(route), done: (result) => { writeToast(result, '已解除目录链接'); refresh(route) } })
      return [pathLabel(binding.path), labelFor(gitModes, binding.git_mode), h('div', {}, projectionBadge(bindingStatus(binding, projection)),
        projection?.last_error && h('div', { class: 'muted ellipsis', title: projection.last_error, text: projection.last_error })),
      dateLabel(projection?.updated_at), button('解除链接', unlink, 'danger')]
    })
    content = panel(panelHead('绑定目录', `${project.bindings.length} 个目录绑定，包含已登记的工作树。`, button('链接目录', () => bindProject(route, dirs, roots, project), '', 'plus')),
      bindings.length ? table([['路径', 43], ['Git 模式', 14], ['投影状态', 15], ['更新时间', 16], ['操作', 12, 'cell-action']], bindings)
        : empty('link', '没有绑定目录', '链接该项目的工作目录或工作树以启用投影。'))
  }
  return resultPage([
    pageHead(project.name, '', [
      button('刷新', () => refresh(route), 'ghost', 'refresh'),
      button('批量导入', () => {
        state.importPreset = { scope_type: 'project', scope_id: project.id, directory: project.bindings[0]?.path || '' }
        go('imports')
      }, '', 'upload'),
      button('项目整理', () => {
        state.maintenanceProjectId = project.id
        go('maintenance')
      }, '', 'sparkle'),
      button('编辑项目', () => projectForm(route, dirs, project), '', 'edit'),
    ], ['返回项目目录', () => go('projects')]),
    project.description.trim() && h('p', { class: 'detail-description relationship-description muted', text: project.description.trim() }),
    (project.auto_registered || project.repo_identity || project.groups.length > 0) && h('div', { class: 'project-metadata' },
      project.auto_registered && badge('自动识别'),
      project.repo_identity && h('div', { class: 'project-metadata-item' },
        h('span', { text: 'Git 仓库标识' }), pathLabel(project.repo_identity)),
      project.groups.length > 0 && h('div', { class: 'project-metadata-item' }, h('span', { text: '所属分组' }), groupBadges(project, dirs))),
    tabs([['binding', '目录绑定与投影', 'link'], ['project-memory', '项目记忆', 'memory'], ['templates', '引用模板', 'template'], ['links', '项目引用', 'link'], ['files', '文件预览', 'file']], tab,
      (id, keyboard) => changeTab(route, id, keyboard)), tabPanel(tab, content),
  ].filter(Boolean), project.name)
}

async function templatesPage(route) {
  const data = directory(await api('/api/templates'))
  if (route.id) return templateDetail(route, data)
  const cards = data.templates.map((template) => {
    const open = () => go('templates', template.id)
    return h('article', { class: 'group-card template-card', onclick: (event) => {
      if (!event.target.closest('button') && !window.getSelection()?.toString()) open()
    } }, h('div', { class: 'group-card-head' },
      h('div', { class: 'identity' }, tile('template'), h('div', { class: 'ellipsis' },
        textLink(template.name, open), pathLabel(template.slug))), icon('right')),
    h('p', { class: 'template-description', text: template.description || '暂无描述' }),
    h('div', { class: 'group-card-foot' },
      h('span', {}, icon('memory'), h('strong', { text: num.format(template.memoryCount) }), '条记忆'),
      h('span', {}, icon('link'), h('strong', { text: num.format(template.referenceCount) }), '处引用')))
  })
  return resultPage([pageHead('公共模板', '通过模板在全局、分组或项目间共享核心记忆。', [
    button('导入内置预设', () => importPresets(route, data), '', 'download', { disabled: !data.presets.length }),
    button('新建模板', () => templateForm(route, data), 'primary', 'plus'),
  ]), cards.length ? h('div', { class: 'group-grid' }, cards)
    : panel(empty('template', '还没有公共模板', '导入预设或新建模板后，即可添加记忆并设置引用范围。'))])
}
function templateForm(route, data, template) {
  const name = h('input', { required: true, maxlength: 120, value: template?.name, placeholder: '例如：代码审查规范' })
  const slug = h('input', { value: template?.slug, maxlength: 64, spellcheck: 'false', placeholder: '例如：code-review' })
  const description = h('textarea', { rows: 3, maxlength: 400, value: template?.description, placeholder: '说明模板包含的记忆及适用场景' })
  const form = h('div', { class: 'stack' }, field('模板名称', name), field('模板标识（slug，可选）', slug), field('描述（可选）', description))
  modalForm(template ? '编辑模板' : '新建模板', form, template ? '保存' : '创建模板', () => {
    if (!name.value.trim()) throw Error('请输入模板名称。')
    return write(template ? endpoint('templates', template.id) : '/api/templates', template ? 'PATCH' : 'POST', {
      name: name.value.trim(), slug: slug.value.trim() || undefined, description: description.value.trim(), expectedConfigHash: data.configHash,
    })
  }, { reload: reloadOnConflict(route), done: (result) => { writeToast(result, template ? '模板已保存' : '已创建模板'); refresh(route) } })
}
function importPresets(route, data) {
  const existing = new Set(data.templates.map(({ slug }) => slug))
  const available = []
  const rows = data.presets.map((preset) => {
    const imported = existing.has(preset.slug)
    const input = h('input', { type: 'checkbox', value: preset.slug, disabled: imported, 'aria-label': preset.name })
    if (!imported) available.push(input)
    return h('label', { class: 'check-row template-option' }, input, h('span', {}, h('strong', { text: preset.name }),
      h('code', { class: 'option-note', text: preset.slug }), preset.description && h('span', { class: 'option-note', text: preset.description })),
    imported && badge('标识已存在'))
  })
  const selected = () => available.filter((input) => input.checked).map((input) => input.value)
  const all = h('input', { type: 'checkbox' })
  const syncSelection = () => {
    const count = selected().length
    all.checked = count === available.length
    all.indeterminate = count > 0 && count < available.length
  }
  all.addEventListener('change', () => { for (const input of available) input.checked = all.checked })
  for (const input of available) input.addEventListener('change', syncSelection)
  const choices = h('div', { class: 'check-list', role: 'group', 'aria-label': '预设模板' },
    available.length > 1 && h('label', { class: 'check-row' }, all, '全选可导入的预设'), rows)
  if (!available.length) {
    const modal = openDialog('导入内置预设')
    modal.body.append(choices)
    modal.setActions(button('关闭', modal.close))
    return
  }
  modalForm('导入内置预设', choices, '导入所选模板', () => {
    const presets = selected()
    if (!presets.length) throw Error('请至少选择一个预设模板。')
    const selection = presets.length === 1 ? { preset: presets[0] } : { presets }
    return write('/api/templates', 'POST', { ...selection, expectedConfigHash: data.configHash })
  }, { reload: reloadOnConflict(route), done: (result) => { writeToast(result, '预设模板已导入'); refresh(route) } })
}
async function templateDetail(route, data) {
  const back = ['返回公共模板', () => go('templates')]
  const template = data.byTemplate.get(route.id)
  if (!template) return resultPage([pageHead('模板不存在', '', [], back)])
  const tab = route.tab || 'template-memory'
  const remove = () => confirm('删除模板', `删除「${template.name}」后，此模板会从所有引用范围和记忆库中移除。`, '删除模板',
    () => write(endpoint('templates', template.id), 'DELETE', { expectedConfigHash: data.configHash }),
    { reload: reloadOnConflict(route), done: (result) => {
      writeToast(result, '已删除模板')
      if (state.route === route) go('templates')
    } })
  let content
  if (tab === 'references') {
    content = templateReferences(route, data, template)
  } else {
    const { memories } = await api(query('/api/memories', { scopeType: 'template', scopeId: template.id, status: 'active' }))
    const add = button('新增模板记忆', () => memoryForm(route, data, { scopeType: 'template', scopeId: template.id, lockScope: true, templates: true }), 'primary', 'plus')
    content = memoryList(memories, data, panelHead('模板记忆', '', add))
  }
  return resultPage([
    pageHead(template.name, `模板标识：${template.slug}`, [button('编辑信息', () => templateForm(route, data, template), '', 'edit'),
      button('删除模板', remove, 'danger', 'trash')], back),
    template.description && h('p', { class: 'template-detail-description', text: template.description }),
    tabs([['template-memory', '模板记忆', 'memory'], ['references', '引用范围', 'link']], tab,
      (id, keyboard) => changeTab(route, id, keyboard)),
    tabPanel(tab, content),
  ].filter(Boolean), template.name)
}
function templateReferenceEditor(route, directory) {
  const inputs = []
  const message = h('div', { class: 'stack', hidden: true })
  function bind(input, templateId, targetType, targetId) {
    inputs.push(input)
    input.addEventListener('change', async () => {
      const checked = input.checked
      const focused = document.activeElement === input
      for (const control of inputs) control.disabled = true
      message.hidden = true
      let stale = false
      try {
        const result = await write(endpoint('templates', templateId, '/reference'), 'POST', {
          targetType, targetId, action: checked ? 'attach' : 'detach', expectedConfigHash: directory.configHash,
        })
        directory.configHash = result.configHash
        writeToast(result, checked ? '已添加模板引用' : '已移除模板引用')
      } catch (error) {
        input.checked = !checked
        stale = error.status === 409
        message.replaceChildren(...errorWithReload(error, reloadOnConflict(route)).filter(Boolean))
        message.hidden = false
      } finally {
        for (const control of inputs) control.disabled = stale
        if (!stale && focused && input.isConnected && document.activeElement === document.body) input.focus({ preventScroll: true })
      }
    })
    return input
  }
  return { bind, message }
}
function referenceOption(input, name, description, open) {
  return h('div', { class: 'reference-option' },
    h('label', { class: 'check-row template-option' }, input, h('span', {}, h('strong', { text: name }), description)),
    open && iconButton(`查看模板：${name}`, 'right', open))
}
function referenceList(title, options, { description, emptyMessage } = {}) {
  return panel(panelHead(title, description), options.length
    ? h('div', { class: 'check-list reference-list', role: 'group', 'aria-label': title }, options)
    : h('p', { class: 'panel-body muted', text: emptyMessage }))
}
function templateReferences(route, data, template) {
  const editor = templateReferenceEditor(route, data)
  const global = editor.bind(switchInput(data.scopesTemplates.includes(template.id), '全局引用'), template.id, 'global')
  const checks = (items, type) => items.map((item) => {
    const input = h('input', { type: 'checkbox', checked: item.templates?.includes(template.id), 'aria-label': item.name })
    const identifier = item.slug || item.bindings?.[0]?.path
    return referenceOption(editor.bind(input, template.id, type, item.id), item.name, identifier && pathLabel(identifier))
  })
  return [editor.message, h('div', { class: 'panel switch-panel' },
    settingsRow('全局引用', '允许读取全局记忆的项目可使用此模板。', global, 'label')),
    h('div', { class: 'reference-grid' },
      referenceList('分组', checks(data.groups, 'group'), { emptyMessage: '暂无分组。' }),
      referenceList('项目', checks(data.projects, 'project'), { emptyMessage: '暂无项目。' }))]
}
function scopeTemplateReferences(route, dirs, targetType, target) {
  if (!dirs.templates.length) return panel(panelHead('引用模板', '', button('打开公共模板', () => go('templates'), '', 'right')),
    empty('template', '暂无公共模板', '创建模板后，可在此添加引用。'))
  const editor = templateReferenceEditor(route, dirs)
  const options = dirs.templates.map((template) => {
    const input = h('input', { type: 'checkbox', checked: target.templates?.includes(template.id), 'aria-label': template.name })
    const notes = [pathLabel(template.slug), template.description && h('span', { class: 'option-note', text: template.description })]
    return referenceOption(editor.bind(input, template.id, targetType, target.id), template.name, notes,
      () => go('templates', template.id, 'references'))
  })
  return [editor.message, referenceList('引用模板', options, { description: `管理此${targetType === 'group' ? '分组' : '项目'}直接引用的模板。` })]
}

function memoryList(memories, dirs, heading, capped = memories.length === 500) {
  const target = h('section', { class: 'panel memory-list' })
  const pageSize = 20
  const columns = [['记忆', 43], ['分类 / 领域专题', 23], ['层级 / 存储', 16], ['更新时间', 18]]
  function draw(page) {
    const start = page * pageSize
    const rows = memories.slice(start, start + pageSize).map((memory) => {
      const open = () => memoryDrawer(memory, dirs, state.route)
      const scope = scopeName(memory, dirs)
      const category = dirs.categories.find(({ id }) => id === memory.category)
      const scopeLabel = memory.scope_type === 'global' ? scope : `${labelFor([...scopeTypeLabels, templateScope], memory.scope_type)} ${scope}`
      const meta = [category?.title, scopeLabel, labelFor(memorySourceLabels, memory.source),
        memory.status !== 'active' && memoryStates[memory.status]].filter(Boolean).join(' · ')
      const storage = `${memory.tier === 'core' ? '核心' : '情景'} · ${labelFor(localityLabels, memory.locality)}`
      const marker = memory.locality === 'machine' ? 'machine' : memory.topic ? 'link' : null
      return reachableRow(open, [h('div', { class: 'memory-identity' }, textLink(memory.title, open),
        h('div', { class: 'memory-meta' }, marker && h('span', { title: memory.locality === 'machine' ? '本机记忆' : '已标记领域专题' }, icon(marker)),
          h('span', { class: 'ellipsis', title: meta, text: meta }))),
      h('div', { class: 'memory-taxonomy' }, category ? badge(category.title) : h('span', { class: 'muted', text: '—' }),
        memory.topic && h('span', { class: 'memory-topic ellipsis', title: memory.topic, text: memory.topic })),
      h('span', { class: 'muted', text: storage }), dateLabel(memory.updated_at)])
    })
    const foot = (rows.length || capped) && h('div', { class: 'table-foot pagination' }, h('span', {
      text: [rows.length && `显示 ${start + 1}–${start + rows.length} 条，共 ${num.format(memories.length)} 条`,
        capped && '查询已达 500 条上限。可缩小分类、范围或搜索条件。'].filter(Boolean).join(' · '),
    }), memories.length > pageSize && actions(
      iconButton('上一页', 'left', () => draw(page - 1)), iconButton('下一页', 'right', () => draw(page + 1))))
    if (foot && memories.length > pageSize) {
      const [previous, next] = foot.querySelectorAll('button')
      previous.disabled = page === 0
      next.disabled = start + rows.length >= memories.length
    }
    target.replaceChildren(...[heading, rows.length ? table(columns, rows) : empty('memory', '没有匹配的记忆', '可以调整筛选条件或新建记忆。'), foot].filter(Boolean))
  }
  draw(0)
  return target
}
function memoryFilterParams(filters) {
  const params = { ...filters }
  if (params.scopeType === 'group' && params.groupId) params.scopeId = params.groupId
  else delete params.scopeId
  delete params.groupId
  delete params.topic
  return params
}
async function memoriesPage(route) {
  state.filters = state.filters || { status: 'active' }
  if (state.filters.status === undefined) state.filters.status = 'active'
  const [dirs, data] = await Promise.all([loadDirectory(), api(query('/api/memories', memoryFilterParams(state.filters)))])
  const holder = h('div', { id: 'memory-results' })
  const filters = state.filters
  let results = data.memories
  const search = h('input', { type: 'search', placeholder: '搜索记忆…', value: filters.query, 'aria-label': '搜索记忆' })
  const project = select([['', '全部项目'], ...dirs.projects.map((item) => [item.id, item.name])], filters.projectId, { 'aria-label': '项目' })
  const group = select([['', '全部分组'], ...dirs.groups.map((item) => [item.id, item.name])], filters.groupId, { 'aria-label': '分组' })
  const tier = select([['', '全部层级'], ...tierLabels], filters.tier, { 'aria-label': '层级' })
  const category = select([['', '全部分类'], ...dirs.categories.map(({ id, title }) => [id, title])], filters.category, { 'aria-label': '分类' })
  const locality = select([['', '存储方式'], ...localityLabels], filters.locality, { 'aria-label': '存储方式' })
  const status = select([['', '全部状态'], ...Object.entries(memoryStates)], filters.status, { 'aria-label': '状态' })
  const topic = h('select', { 'aria-label': '领域专题' })
  function showResults() {
    const selected = state.filters.topic || ''
    const topics = [...new Set([selected, ...results.map((memory) => memory.topic)].filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'zh-CN'))
    topic.replaceChildren(h('option', { value: '', text: '全部领域专题' }), ...topics.map((value) => h('option', { value, text: value })))
    topic.value = selected
    holder.replaceChildren(memoryList(selected ? results.filter((memory) => memory.topic === selected) : results, dirs, null, results.length === 500))
  }
  const scopeTabs = [['', '全部'], ['global', '全局'], ['group', '分组'], ['project', '项目']]
  const activeScope = () => state.filters.scopeType || ''
  const activeOrigin = () => state.filters.origin || ''
  const referenceBar = h('div', { class: 'reference-bar' })
  const createButton = button('新建记忆', create, 'primary', 'plus')
  const ownerFor = (target) => target.type === 'global' ? { templates: dirs.scopesTemplates }
    : target.type === 'group' ? dirs.byGroup.get(target.key) : dirs.byProject.get(target.key)
  const currentTarget = () => {
    const scope = activeScope()
    if (scope === 'global') return { type: 'global' }
    if (scope === 'group' && group.value) return { type: 'group', key: group.value }
    if (scope === 'project' && project.value) return { type: 'project', key: project.value }
    if (!scope && project.value) return { type: 'project', key: project.value }
    return null
  }
  const targetLabel = (target) => target.type === 'global' ? '全局'
    : target.type === 'group' ? `分组：${dirs.groupName(target.key)}` : `项目：${dirs.projectName(target.key)}`
  function templateChip(template, note) {
    return button(template.name, () => go('templates', template.id), 'reference-chip', undefined, {
      title: note || `查看公共模板：${template.name}`,
    })
  }
  const templateChips = (ids, note) => ids.map((id) => dirs.byTemplate.get(id)).filter(Boolean)
    .map((template) => templateChip(template, note))
  function inheritedTemplates(target) {
    if (target?.type !== 'project') return []
    const projectData = ownerFor(target)
    const direct = projectData?.templates || []
    const fromGroups = (projectData?.groups || []).flatMap((id) => dirs.byGroup.get(id)?.templates || [])
    return [...new Set([...fromGroups, ...dirs.scopesTemplates])].filter((id) => !direct.includes(id))
  }
  function renderReferenceBar() {
    const target = currentTarget()
    const count = target ? new Set([...(ownerFor(target)?.templates || []), ...inheritedTemplates(target)]).size : dirs.templates.length
    referenceBar.replaceChildren(button(`引用公共模板 · ${num.format(count)} 个`, () => openReferenceModal(target),
      'ghost reference-trigger', 'link', { title: target ? targetLabel(target) : '选择目标范围并管理公共模板引用' }))
  }
  function openReferenceModal(lockedTarget = currentTarget()) {
    if (!dirs.templates.length) {
      const modal = openDialog('引用公共模板')
      modal.body.append(h('p', { class: 'dialog-intro', text: '还没有可用的公共模板。可前往「公共模板」页面导入内置预设或新建模板。' }))
      modal.setActions(button('关闭', modal.close),
        button('前往公共模板', () => { modal.close(); go('templates') }, 'primary', 'template'))
      return
    }
    let typeSelect, ownerSelect, ownerField
    const readTarget = () => {
      if (lockedTarget) return lockedTarget
      const type = typeSelect.value
      if (type === 'global') return { type: 'global' }
      return ownerSelect.value ? { type, key: ownerSelect.value } : null
    }
    const inherited = h('div', { class: 'reference-group' })
    const checks = h('div', { class: 'check-list', role: 'group', 'aria-label': '公共模板' })
    function drawChecks() {
      const target = readTarget()
      const owner = target ? ownerFor(target) : null
      const selected = new Set(owner?.templates || [])
      const inheritedIds = inheritedTemplates(target)
      inherited.hidden = !inheritedIds.length
      inherited.replaceChildren(h('span', { class: 'reference-label', text: '通过分组/全局继承' }), templateChips(inheritedIds))
      checks.replaceChildren(...dirs.templates.map((template) => {
        const input = h('input', { type: 'checkbox', value: template.id, checked: selected.has(template.id), 'aria-label': template.name })
        const description = template.description && h('span', { class: 'option-note', text: template.description })
        return referenceOption(input, template.name, description, () => go('templates', template.id))
      }))
    }
    const parts = [h('p', { class: 'dialog-intro', text: lockedTarget
      ? `管理「${targetLabel(lockedTarget)}」直接引用的公共模板。`
      : '选择要应用引用的目标级别，然后勾选需要的公共模板。' })]
    if (lockedTarget) {
      parts.push(h('div', { class: 'notice' }, icon('link'), h('span', { text: `当前目标：${targetLabel(lockedTarget)}` })))
    } else {
      const initialType = ['global', 'group', 'project'].includes(activeScope()) ? activeScope() : 'global'
      typeSelect = select(referenceTargetLabels, initialType, { 'aria-label': '目标级别' })
      ownerSelect = h('select', { 'aria-label': '目标范围' })
      ownerField = h('label', { class: 'field' }, h('span', { text: '目标范围' }), ownerSelect)
      const fillOwners = () => {
        const type = typeSelect.value
        ownerField.hidden = type === 'global'
        const items = type === 'group' ? dirs.groups.map((item) => [item.id, item.name])
          : dirs.projects.map((item) => [item.id, item.name])
        const options = type === 'global' ? [['global', '全局']]
          : [['', type === 'group' ? '请选择分组' : '请选择项目'], ...items]
        ownerSelect.replaceChildren(...options.map(([value, label]) => h('option', { value, text: label })))
        const preferred = type === 'group' ? group.value : type === 'project' ? project.value : ''
        if (preferred && items.some(([id]) => id === preferred)) ownerSelect.value = preferred
      }
      fillOwners()
      typeSelect.addEventListener('change', () => { fillOwners(); drawChecks() })
      ownerSelect.addEventListener('change', drawChecks)
      parts.push(h('div', { class: 'field-grid' }, field('目标级别', typeSelect), ownerField))
    }
    parts.push(inherited, h('div', { class: 'stack' }, h('strong', { text: '可用公共模板' }), checks))
    drawChecks()
    modalForm('引用公共模板', h('div', { class: 'stack' }, parts), '应用引用', async () => {
      const target = readTarget()
      if (!target) throw Error('请选择目标范围。')
      const owner = ownerFor(target)
      if (!owner) throw Error('目标范围不存在，请重新选择。')
      const checked = new Set([...checks.querySelectorAll('input[type="checkbox"]')].filter((input) => input.checked).map((input) => input.value))
      let hash = dirs.configHash
      let applied = 0
      let lastResult
      try {
        for (const template of dirs.templates) {
          const wanted = checked.has(template.id)
          const exists = owner.templates.includes(template.id)
          if (wanted === exists) continue
          lastResult = await write(endpoint('templates', template.id, '/reference'), 'POST', {
            targetType: target.type, targetId: target.type === 'global' ? undefined : target.key,
            action: wanted ? 'attach' : 'detach', expectedConfigHash: hash,
          })
          hash = lastResult.configHash
          dirs.configHash = hash
          const index = owner.templates.indexOf(template.id)
          if (wanted && index < 0) owner.templates.push(template.id)
          else if (!wanted && index >= 0) owner.templates.splice(index, 1)
          applied++
          renderReferenceBar()
        }
      } catch (error) {
        if (applied) error.context = `已更新 ${applied} 个引用。`
        throw error
      }
      return { applied, lastResult }
    }, { reload: reloadOnConflict(route), done: (result) => {
      if (result.applied) {
        writeToast(result.lastResult || {}, `已更新 ${result.applied} 个公共模板引用`)
        renderReferenceBar()
        void searchList()
      } else toast('公共模板引用未发生变化')
    } })
  }
  let latest = 0
  const syncTabs = () => {
    for (const item of tabBar.querySelectorAll('button')) {
      const value = item.dataset.scope || ''
      item.hidden = activeOrigin() === 'auto' && value === 'global'
      const selected = value === activeScope()
      item.setAttribute('aria-selected', String(selected))
      item.tabIndex = selected ? 0 : -1
    }
    group.hidden = activeScope() !== 'group'
  }
  const syncOrigin = () => {
    for (const item of originBar.querySelectorAll('button')) {
      const selected = item.dataset.origin === activeOrigin()
      item.setAttribute('aria-selected', String(selected))
      item.tabIndex = selected ? 0 : -1
    }
    createButton.hidden = activeOrigin() === 'auto'
  }
  async function searchList() {
    const version = ++latest
    state.filters = { query: search.value.trim(), projectId: project.value, origin: activeOrigin(),
      scopeType: activeScope(), groupId: activeScope() === 'group' ? group.value : '',
      tier: tier.value, locality: locality.value, status: status.value, category: category.value, topic: topic.value }
    syncFilterToggle()
    renderReferenceBar()
    holder.setAttribute('aria-busy', 'true')
    try {
      const { memories } = await api(query('/api/memories', memoryFilterParams(state.filters)))
      if (version === latest && holder.isConnected) {
        results = memories
        showResults()
      }
    } catch (error) {
      if (version === latest && holder.isConnected) holder.replaceChildren(notice(responseError(error), 'error'))
    } finally {
      if (version === latest) holder.setAttribute('aria-busy', 'false')
    }
  }
  const applyOrigin = (value) => {
    state.filters.origin = value
    if (value === 'auto' && state.filters.scopeType === 'global') state.filters.scopeType = ''
    syncOrigin()
    syncTabs()
    renderReferenceBar()
    void searchList()
  }
  const applyScope = (value) => {
    state.filters.scopeType = value
    syncTabs()
    renderReferenceBar()
    void searchList()
  }
  const visibleScopeTabs = () => activeOrigin() === 'auto' ? scopeTabs.filter(([value]) => value !== 'global') : scopeTabs
  const originBar = h('div', { class: 'origin-bar' },
    h('div', { class: 'origin-tabs', role: 'tablist', 'aria-label': '按来源筛选' },
      originFilters.map(([value, label]) => h('button', {
        type: 'button', role: 'tab', 'data-origin': value, 'aria-selected': String(activeOrigin() === value),
        title: originHints[value], text: label,
        onclick: () => applyOrigin(value),
        onkeydown: (event) => {
          const index = originFilters.findIndex(([item]) => item === value)
          const offsets = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: originFilters.length - 1 }
          if (!Object.hasOwn(offsets, event.key)) return
          event.preventDefault()
          const [next] = originFilters[(offsets[event.key] + originFilters.length) % originFilters.length]
          applyOrigin(next)
          originBar.querySelector(`[data-origin="${next}"]`)?.focus()
        },
      }))))
  const tabBar = h('div', { class: 'scope-tabs', role: 'tablist', 'aria-label': '按作用域筛选' },
    scopeTabs.map(([value, label]) => h('button', {
      type: 'button', role: 'tab', 'data-scope': value, 'aria-selected': String(activeScope() === value),
      text: label,
      onclick: () => applyScope(value),
      onkeydown: (event) => {
        const tabs = visibleScopeTabs()
        const index = tabs.findIndex(([item]) => item === value)
        const offsets = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }
        if (!Object.hasOwn(offsets, event.key)) return
        event.preventDefault()
        const [next] = tabs[(offsets[event.key] + tabs.length) % tabs.length]
        applyScope(next)
        tabBar.querySelector(`[data-scope="${next}"]`)?.focus()
      },
    })))
  const filterControls = [category, topic, project, group, tier, locality, status]
  const filterCount = h('span', { class: 'filter-count', hidden: true })
  const filterToggle = button('筛选', () => {
    state.memoryFiltersOpen = drawer.hidden
    drawer.hidden = !state.memoryFiltersOpen
    filterToggle.setAttribute('aria-expanded', String(state.memoryFiltersOpen))
  }, 'filter-toggle', 'filter', { 'aria-controls': 'memory-filter-drawer', 'aria-expanded': String(Boolean(state.memoryFiltersOpen)) })
  filterToggle.append(filterCount)
  function syncFilterToggle() {
    const count = filterControls.filter((control) => !control.hidden && (control === status ? control.value !== 'active' : Boolean(control.value))).length
    filterCount.textContent = count
    filterCount.hidden = !count
  }
  const drawer = h('div', { id: 'memory-filter-drawer', class: 'memory-filter-drawer', hidden: !state.memoryFiltersOpen },
    filterControls, button('重置', () => {
      for (const control of [search, ...filterControls]) control.value = control === status ? 'active' : ''
      state.filters = { status: 'active' }
      syncTabs()
      syncOrigin()
      void searchList()
    }, 'ghost', 'refresh'))
  const form = h('form', { class: 'search-tools memory-search', role: 'search', onsubmit: (event) => { event.preventDefault(); void searchList() } },
    h('div', { class: 'search-box' }, icon('search'), search,
      h('button', { type: 'submit', class: 'ghost search-submit', 'aria-label': '搜索', title: '搜索' }, icon('right'))))
  const previewButton = button('文件预览', () => filePreviewModal(dirs, project.value, route), '', 'file', {
    disabled: !dirs.projects.length && !dirs.groups.length,
  })
  function create() {
    const tabScope = activeScope()
    memoryForm(route, dirs, {
      scopeType: tabScope || undefined,
      scopeId: (tabScope === 'project' ? project.value : tabScope === 'group' ? group.value : '') || undefined,
    })
  }
  for (const control of filterControls) {
    if (control !== topic) control.addEventListener('change', searchList)
  }
  topic.addEventListener('change', () => {
    state.filters.topic = topic.value
    syncFilterToggle()
    showResults()
  })
  syncTabs()
  syncOrigin()
  showResults()
  syncFilterToggle()
  renderReferenceBar()
  return resultPage([pageHead('记忆库', '搜索和浏览跨项目的核心记忆与情景记忆。'),
    h('div', { class: 'memory-filters' },
      h('div', { class: 'memory-toolbar' }, originBar, tabBar, form, filterToggle, h('div', { class: 'memory-actions' }, previewButton, createButton)),
      drawer, referenceBar), holder])
}

let taxonomyFieldsId = 0
const recallScopes = [...scopeTypeLabels, templateScope, ['linked', '引用项目 (linked)']]
const recallLayers = [['core', '核心记忆 (core)'], ['episodic', '情景记忆 (episodic)'], ['transcript', '会话记录 (transcript)']]
const recallLayerBadges = { core: ['核心', 'accent'], episodic: ['情景', 'cyan'], transcript: ['会话记录', ''] }
const workspaceView = '全部工作区（管理视角）'

function recallChecks(title, options, defaults = [], description) {
  const inputs = options.map(([value, label]) => {
    const input = h('input', { type: 'checkbox', value, checked: defaults.includes(value),
      'aria-describedby': value === 'transcript' ? 'recall-transcript-hint' : undefined })
    return { input, label }
  })
  return {
    node: h('fieldset', { class: 'recall-checks' }, h('legend', { text: title }),
      h('div', { class: 'recall-options' }, inputs.map(({ input, label }) => h('label', { class: 'check-row' }, input, label))), description),
    get: (value) => inputs.find(({ input }) => input.value === value).input,
    selected: () => inputs.filter(({ input }) => input.checked && !input.disabled).map(({ input }) => input.value),
  }
}

function recallBody(content) {
  const body = prose(content)
  const excerpt = content.split('\n', 7).join('\n').slice(0, 440)
  if (excerpt.length === content.length) return body
  const toggle = button('展开正文', () => {
    const expanded = toggle.getAttribute('aria-expanded') !== 'true'
    body.textContent = expanded ? content : `${excerpt}…`
    toggle.setAttribute('aria-expanded', String(expanded))
    toggle.textContent = expanded ? '收起正文' : '展开正文'
  }, 'text-button', undefined, { 'aria-expanded': 'false' })
  body.textContent = `${excerpt}…`
  return h('div', { class: 'recall-copy' }, body, toggle)
}

function recallHit(hit, index, dirs, route, rerun) {
  const transcript = hit.layer === 'transcript'
  const category = dirs.categories.find(({ id }) => id === hit.category)
  const scopeType = transcript ? 'project' : hit.scope_type
  const scope = labelFor(recallScopes, scopeType)
  const linked = hit.access_via === 'linked'
  const owner = linked ? `来自 ${hit.linked_from_project_name} · 只读` :
    transcript || scopeType === 'global' ? scope : `${scope} · ${scopeName(hit, dirs)}`
  const open = transcript ? () => go('sessions', hit.session_id) : () => memoryDrawer(hit, dirs, route, rerun)
  return h('li', { class: 'panel recall-hit' },
    h('div', { class: 'badge-row' }, h('code', { class: 'recall-rank', text: `#${index + 1}` }),
      badge(...recallLayerBadges[hit.layer || hit.tier]), badge(owner, linked ? 'accent' : ''), localityBadge(transcript ? 'machine' : hit.locality),
      hit.tier === 'core' && category && badge(category.title), hit.topic && badge(hit.topic)),
    h('h3', {}, linked ? hit.title : button(hit.title || (transcript ? '未命名会话' : '未命名记忆'), open, 'text-button recall-title')),
    hit.document_path && h('div', {}, pathLabel(hit.document_path)),
    recallBody(hit.content ?? hit.summary ?? ''))
}

function recallResults(data, dirs, route, rerun) {
  const { results, total, durationMs, ftsQuery } = data
  const raw = JSON.stringify(results, null, 2)
  return [h('div', { class: 'panel recall-metrics', role: 'status' },
    h('strong', { text: `命中 ${num.format(total)} 条` }), h('span', { text: `耗时 ${durationMs} ms` }),
    h('div', { class: 'recall-fts' }, 'FTS 查询', ftsQuery ? h('code', { text: ftsQuery })
      : h('span', { text: data.query.trim() ? '无可检索关键词' : '无关键词（按默认排序）' }))),
  results.length ? h('ol', { class: 'recall-hits', 'aria-label': '命中列表' }, results.map((hit, index) => recallHit(hit, index, dirs, route, rerun)))
    : panel(empty('search', '未命中记忆', '可以更换查询词或调整检索条件后再试。')),
  h('details', { class: 'panel recall-raw' }, h('summary', { text: '查看原始 MCP 返回 JSON' }),
    actions(button('复制 JSON', () => copy(raw, 'JSON 已复制'), '', 'copy')), h('pre', { text: raw }))]
}

async function searchTestPage(route) {
  const dirs = await loadDirectory()
  const project = select([...dirs.projects.map(({ id, name }) => [id, name]), ['', workspaceView]], dirs.projects[0]?.id ?? '')
  const text = h('input', { type: 'search', placeholder: '输入测试问题或关键词，例如：cx2、模拟器空间、云备份…' })
  const transcriptHint = h('p', { id: 'recall-transcript-hint', class: 'field-help', text: '仅项目视角支持会话检索' })
  const layers = recallChecks('检索层级', recallLayers, ['core', 'episodic'], transcriptHint)
  const scopes = recallChecks('作用范围', recallScopes, [], h('p', { class: 'field-help', text: '全不选时搜索此视角允许的全部范围' }))
  const compact = select([['false', '完整正文'], ['true', 'MCP 摘要 (compact)']], 'false')
  const match = select([['auto', '自动放宽'], ['strict', '全部词匹配'], ['task', '按任务召回']], 'auto')
  const linkedSource = select([['', '全部来源']], '')
  const sourceField = field('引用来源', linkedSource)
  const category = select([['', '全部分类'], ...dirs.categories.map(({ id, title }) => [id, title])], '')
  const topic = h('input', { type: 'text', placeholder: '留空不限，__none__ 匹配无领域专题' })
  const limit = h('input', { type: 'number', min: 1, max: 100, step: 1, required: true, value: '20' })
  const advanced = h('details', { class: 'recall-advanced' }, h('summary', { text: '高级条件' }),
    h('div', { class: 'recall-advanced-fields' }, field('关键词匹配', match), field('核心分类', category), field('领域专题（精确匹配）', topic), field('返回条数上限 (1-100)', limit), sourceField))
  const diagnostics = h('div', { class: 'recall-context', role: 'status' })
  const suggestions = h('div', { class: 'recall-suggestions', hidden: true })
  const output = h('section', { class: 'recall-output', 'aria-label': '测试结果' })
  const runButton = button('运行测试', undefined, 'primary', 'search', { type: 'submit' })
  const form = h('form', { class: 'panel recall-form', onsubmit: (event) => { event.preventDefault(); void run() } },
    h('div', { class: 'recall-main' }, field('模拟视角', project), field('测试查询', text),
      actions(runButton, button('清空', clear))),
    h('div', { class: 'recall-filters' }, layers.node, scopes.node, field('返回模式', compact)),
    advanced, suggestions, diagnostics)
  let requestVersion = 0

  function setPerspective() {
    const transcript = layers.get('transcript')
    transcript.disabled = !project.value
    const links = dirs.byProject.get(project.value)?.linked_projects ?? []
    scopes.get('linked').disabled = !project.value
    linkedSource.replaceChildren(h('option', { value: '', text: '全部来源' }),
      ...links.map((id) => h('option', { value: id, text: dirs.projectName(id) })))
    sourceField.hidden = !links.length
    transcriptHint.hidden = !transcript.disabled
    if (!layers.selected().length) layers.get('core').checked = true
    const name = project.selectedOptions[0].textContent
    diagnostics.replaceChildren(icon('shield'), h('span', { text: `模拟视角：${name} · 正在读取生效范围…` }))
    suggestions.hidden = true
    void run()
  }
  function clear() {
    requestVersion++
    runButton.disabled = false
    output.removeAttribute('aria-busy')
    text.value = ''
    for (const [value] of recallLayers) layers.get(value).checked = value !== 'transcript'
    for (const [value] of recallScopes) scopes.get(value).checked = false
    compact.value = 'false'
    match.value = 'auto'
    category.value = topic.value = linkedSource.value = ''
    limit.value = '20'
    advanced.open = false
    if (!diagnostics.querySelector('strong')) diagnostics.replaceChildren(icon('shield'), '运行测试后显示当前视角的生效范围。')
    output.replaceChildren(panel(empty('search', '准备运行测试', '可输入关键词，也可直接运行空查询。')))
    text.focus()
  }
  async function run() {
    const version = ++requestVersion
    const current = () => state.route === route && version === requestVersion
    const selectedLayers = layers.selected()
    if (!selectedLayers.length) {
      output.removeAttribute('aria-busy')
      runButton.disabled = false
      output.replaceChildren(notice('请至少选择一个检索层级。', 'error'))
      return
    }
    runButton.disabled = true
    output.setAttribute('aria-busy', 'true')
    output.replaceChildren(h('p', { class: 'muted', role: 'status', text: '正在检索…' }))
    try {
      const data = await api(query('/api/search-test', { projectId: project.value, query: text.value, layers: selectedLayers.join(','),
        scopes: scopes.selected().join(','), linkedFromProjectId: linkedSource.value,
        match: match.value, category: category.value, topic: topic.value.trim(), compact: compact.value, limit: limit.value }))
      if (!current()) return
      const { context } = data
      diagnostics.replaceChildren(icon('shield'), h('strong', { text: `模拟视角：${context.project?.name || workspaceView}` }),
        h('span', { text: `${context.project ? '关联分组' : '分组'}：${context.groups.length}`, title: context.groups.map(({ name }) => name).join('、') }),
        h('span', { text: `${context.project ? '引用模板' : '公共模板'}：${context.templates.length}`, title: context.templates.map(({ name }) => name).join('、') }),
        context.project && h('span', { text: `引用项目：${context.linkedProjectCount}`, title: context.linkedProjects.map(({ name }) => name).join('、') }),
        h('span', { text: `全局读取：${context.allowGlobalRead ? '开启' : '关闭'}` }),
        h('span', { text: `本机：${context.machine.label}` }))
      const cores = data.results.filter((hit) => hit.tier === 'core')
      const words = [...new Set([...cores.map(({ topic }) => topic), ...cores.map(({ category }) => dirs.categories.find(({ id }) => id === category)?.title)].filter(Boolean))].slice(0, 5)
      if (words.length) {
        suggestions.replaceChildren(h('span', { class: 'reference-label', text: '快捷测试词' }), ...words.map((word) =>
          button(word, () => { text.value = word; form.requestSubmit() }, 'reference-chip')))
        suggestions.hidden = false
      }
      output.replaceChildren(...recallResults(data, dirs, route, () => form.requestSubmit()))
    } catch (error) {
      if (!current()) return
      if (!diagnostics.querySelector('strong')) diagnostics.replaceChildren(icon('info'), h('span', { text: '当前视角的生效范围加载失败。' }))
      output.replaceChildren(notice(responseError(error), 'error'))
    } finally {
      if (current()) {
        output.removeAttribute('aria-busy')
        runButton.disabled = false
      }
    }
  }
  project.addEventListener('change', setPerspective)
  return resultPage([pageHead('搜索测试', '按项目视角模拟 Agent 调用 MCP memory_search，验证核心记忆、情景记忆与会话记录的召回结果。'),
    h('div', { class: 'section-stack' }, form, output)], undefined, setPerspective)
}

function taxonomyFields(dirs, memory, target, targetControls = [], contentControls) {
  const id = `taxonomy-${++taxonomyFieldsId}`
  const categoryId = memory?.category || 'conventions'
  const category = select(dirs.categories.map(({ id, title }) => [id, title]), categoryId, { 'aria-describedby': `${id}-category-help` })
  const help = h('p', { id: `${id}-category-help`, class: 'field-help' })
  const topic = h('input', { value: memory?.topic, list: `${id}-topics`, placeholder: '默认留空，仅用于长期业务、功能或子系统' })
  const topics = h('datalist', { id: `${id}-topics` })
  const suggestion = h('div', { class: 'topic-suggestion', role: 'status' })
  const projection = h('div', { class: 'projection-target field-help', role: 'status' })
  const node = h('div', { class: 'taxonomy-fields' }, h('div', { class: 'field-grid' },
    h('div', { class: 'taxonomy-field' }, field('核心分类', category), help),
    h('div', { class: 'taxonomy-field' }, field('领域专题（可选）', topic), topics)),
    suggestion, projection)
  let revision = 0, timer, lastScope
  function update() {
    clearTimeout(timer)
    const request = ++revision
    suggestion.replaceChildren()
    const { scopeType, scopeId, locality, tier, replacesId } = target()
    const scopeKey = `${scopeType}:${scopeId}`
    node.hidden = tier === 'episodic'
    help.textContent = dirs.categories.find(({ id }) => id === category.value)?.description || ''
    if (scopeKey !== lastScope) topics.replaceChildren()
    lastScope = scopeKey
    if (node.hidden) return
    if (!scopeId) { projection.textContent = '选择所属范围后可预览投影目标。'; return }
    projection.textContent = '正在计算投影目标…'
    timer = setTimeout(async () => {
      if (!node.isConnected) return
      try {
        const title = contentControls ? contentControls.title.value.trim() : memory?.title
        const content = contentControls ? contentControls.body.value : memory?.content
        const result = await api('/api/memory-taxonomy', { method: 'POST', body: {
          scopeType, scopeId, locality, category: category.value, topic: topic.value, replacesId, title, content,
        } })
        if (request !== revision || !node.isConnected) return
        topics.replaceChildren(...result.topics.map((value) => h('option', { value })))
        const warning = result.topic_warning
        if (warning) {
          suggestion.append(h('span', { text: warning.message }), button('采用建议', () => {
            if (warning.suggestedCategory) category.value = warning.suggestedCategory
            topic.value = ''
            update()
            topic.focus()
          }, 'ghost'))
        }
        if (result.issue) { projection.textContent = result.issue; return }
        if (!result.paths.length) {
          projection.textContent = '当前范围没有启用文件投影的目标。'
          return
        }
        const caption = scopeType === 'template' ? '将嵌入引用范围的文档' : locality === 'machine' ? '将收录至本机文档' : '将收录至'
        projection.replaceChildren(h('span', { text: caption }),
          h('ul', {}, result.paths.map((path) => h('li', {}, h('code', { text: path }), path.endsWith('/index.md') && '（全文内联）'))))
      } catch (error) {
        if (request === revision && node.isConnected) projection.textContent = responseError(error)
      }
    }, 120)
  }
  for (const control of [category, ...targetControls]) control.addEventListener('change', update)
  topic.addEventListener('input', update)
  if (contentControls) {
    contentControls.title.addEventListener('input', update)
    contentControls.body.addEventListener('input', update)
  }
  update()
  return {
    node,
    fields: () => ({ category: category.value, topic: topic.value || null }),
    setDisabled(disabled) { category.disabled = disabled; topic.disabled = disabled },
  }
}

function memoryForm(route, dirs, { scopeType, scopeId, lockScope = false, memory, done, templates = false, onChange = () => refresh(route) } = {}) {
  const title = h('input', { required: true, value: memory?.title, placeholder: '输入记忆标题' })
  const episodicCategory = h('input', { value: memory?.category ?? 'general' })
  const episodicField = field('分类', episodicCategory)
  const summary = h('input', { value: memory?.summary, placeholder: '填写一段简短摘要' })
  const tags = h('input', { value: memory?.tags?.join(', '), placeholder: '用逗号分隔' })
  const body = h('textarea', { required: true, value: memory?.content, placeholder: '输入记忆正文' })
  const tier = select(tierLabels, 'core')
  const locality = select(localityLabels, 'portable')
  const availableTypes = (templates ? [...scopeTypeLabels, templateScope] : scopeTypeLabels).filter(([type]) => scopeOwnerOptions(dirs, type).length)
  const scope = select(availableTypes, scopeType || state.filters.scopeType, { disabled: Boolean(lockScope) })
  const owner = h('select', { disabled: Boolean(lockScope) })
  const ownerLabel = h('span')
  function fillOwners() {
    setScopeOwner(owner, dirs, scope.value, scopeId)
    ownerLabel.textContent = scope.value === 'template' ? '所属模板' : '所属范围'
    tier.disabled = scope.value !== 'project'
    if (tier.disabled) tier.value = 'core'
  }
  scope.addEventListener('change', fillOwners)
  if (!memory) fillOwners()
  const target = () => ({ scopeType: memory?.scope_type ?? scope.value, scopeId: memory?.scope_id ?? owner.value,
    tier: memory?.tier ?? tier.value, locality: memory?.locality ?? locality.value, replacesId: memory?.id })
  const syncTier = () => { episodicField.hidden = target().tier !== 'episodic' }
  for (const control of [scope, tier]) control.addEventListener('change', syncTier)
  syncTier()
  const taxonomy = taxonomyFields(dirs, memory, target, [scope, owner, tier, locality], { title, body })
  const form = h('div', { class: 'stack' }, field('标题', title), !memory && h('div', { class: 'field-grid' },
    field('作用域', scope), h('label', { class: 'field' }, ownerLabel, owner), field('层级', tier), field('存储方式', locality)),
    field('正文', body), field('摘要（可选）', summary), taxonomy.node, episodicField, field('标签（可选）', tags))
  modalForm(memory ? '编辑记忆' : '新建记忆', form, memory ? '保存' : '创建记忆', () => {
    if (!title.value.trim() || !body.value.trim()) throw Error('请填写标题与正文。')
    const classification = target().tier === 'core' ? taxonomy.fields() : { category: episodicCategory.value.trim() || 'general' }
    const fields = { title: title.value.trim(), ...classification, content: body.value, summary: summary.value,
      tags: tags.value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean) }
    if (memory) return write(endpoint('memories', memory.id), 'PATCH', { ...fields, expectedVersion: memory.version })
    if (!owner.value) throw Error('请选择记忆所属范围。')
    return write('/api/memories', 'POST', { ...fields, scope_type: scope.value, scope_id: owner.value, tier: tier.value, locality: locality.value })
  }, { reload: () => {
    if (memory && done) done(memory.id)
    refresh(route)
  }, done: (result) => {
    writeToast(result, memory ? '记忆已保存' : '记忆已创建')
    done?.(result.memory.id, result)
    onChange()
  } })
}
function markdownInline(line) {
  const tokens = /\\([\\`*_~[\]<>&])|(?<!`)(`+)(?!`)(.+?)(?<!`)\2(?!`)|\*\*([^*]+)\*\*/g
  const nodes = []
  let offset = 0
  for (const { 0: token, 1: escaped, 3: code, 4: bold, index } of line.matchAll(tokens)) {
    if (index > offset) nodes.push(line.slice(offset, index))
    if (escaped) nodes.push(escaped)
    else if (code) {
      const padded = code.startsWith(' ') && code.endsWith(' ') && code.trim()
      nodes.push(h('code', { text: padded ? code.slice(1, -1) : code }))
    } else nodes.push(h('strong', { text: bold }))
    offset = index + token.length
  }
  if (offset < line.length) nodes.push(line.slice(offset))
  return nodes
}
function renderMarkdown(markdown) {
  const root = h('div', { class: 'file-preview-markdown' })
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n')
  let list = null
  let listType = ''
  const closeList = () => { list = null; listType = '' }
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (/^```/.test(line)) {
      closeList()
      index++
      const code = []
      while (index < lines.length && !/^```/.test(lines[index])) { code.push(lines[index]); index++ }
      if (index < lines.length) index++
      root.append(h('pre', { class: 'md-code' }, h('code', { text: code.join('\n') })))
      continue
    }
    if (!line.trim()) { closeList(); index++; continue }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      closeList()
      const depth = heading[1].length
      const tag = depth <= 1 ? 'h2' : depth === 2 ? 'h3' : depth === 3 ? 'h4' : 'h5'
      root.append(h(tag, {}, markdownInline(heading[2])))
      index++
      continue
    }
    const unordered = /^\s*[-*]\s+(.*)$/.exec(line)
    if (unordered) {
      if (!list || listType !== 'ul') { list = h('ul'); listType = 'ul'; root.append(list) }
      list.append(h('li', {}, markdownInline(unordered[1])))
      index++
      continue
    }
    const ordered = /^\s*\d+\.\s+(.*)$/.exec(line)
    if (ordered) {
      if (!list || listType !== 'ol') { list = h('ol'); listType = 'ol'; root.append(list) }
      list.append(h('li', {}, markdownInline(ordered[1])))
      index++
      continue
    }
    const quote = /^\s*>\s?(.*)$/.exec(line)
    if (quote) {
      closeList()
      root.append(h('blockquote', {}, markdownInline(quote[1])))
      index++
      continue
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      closeList()
      root.append(h('hr'))
      index++
      continue
    }
    closeList()
    root.append(h('p', {}, markdownInline(line)))
    index++
  }
  return root
}
function buildPreviewTree(files, rootName) {
  const root = { kind: 'folder', name: rootName, children: new Map() }
  for (const file of files) {
    const parts = String(file.path).split('/').filter(Boolean)
    let cursor = root
    for (let index = 0; index < parts.length - 1; index++) {
      const part = parts[index]
      if (!cursor.children.has(part)) cursor.children.set(part, { kind: 'folder', name: part, children: new Map() })
      cursor = cursor.children.get(part)
    }
    const name = parts.at(-1) || file.path
    cursor.children.set(name, { kind: 'file', name, file })
  }
  return root
}
function readDocument(file, dirs, openMemory) {
  if (!file.entries.length) return renderMarkdown(file.content)
  if (file.isIndex || file.entries.some((entry) => entry.global)) {
    const entries = h('details', { class: 'inline-entries' },
      h('summary', { text: `查看记忆详情（${file.count} 条）` }),
      file.entries.map((entry) => h('div', { class: 'document-entry-head' },
        button(entry.title || '未命名记忆', () => openMemory(entry), 'document-entry-link', 'memory'),
        entry.global && badge('全局'),
        entry.read_only && badge(`${entry.linked_from_project_name} · 单向只读`))))
    return h('div', { class: 'document-reading' }, entries, renderMarkdown(file.content))
  }
  const byCategory = Map.groupBy(file.entries, (entry) => entry.category)
  const body = h('div', { class: 'document-reading' }, h('h2', { text: file.title }))
  if (file.read_only) body.append(notice(`来自项目 ${file.linked_from_project_name} · 单向只读引用。本文档由 GhostMem 自动生成。`))
  if (!file.read_only && (file.count >= 30 || new TextEncoder().encode(file.content).length >= 20 * 1024)) {
    body.append(h('p', { class: 'field-help', text: '若多条记忆围绕同一长期业务、功能或子系统，可用领域专题聚合。' }))
  }
  const categoryTitles = new Map(dirs.categories.map(({ id, title }) => [id, title]))
  for (const [id, entries] of byCategory) {
    const title = categoryTitles.get(id) ?? id
    const heading = file.title === title ? null : h('h3', { text: title })
    body.append(h('section', { class: 'document-category' }, heading, entries.map((entry) =>
      h('article', { class: 'document-entry' },
        h('div', { class: 'document-entry-head' },
          file.read_only ? h('strong', { text: entry.title || '未命名记忆' }) :
            button(entry.title || '未命名记忆', () => openMemory(entry), 'document-entry-link', 'memory'),
          entry.templateName && badge(`来自公共模板 · ${entry.templateName}`, 'accent'),
          entry.global && badge(file.path === 'local/global.md' ? '全局本机记忆' : entry.category === 'preferences' && !entry.topic ? '全局偏好' : '全局记忆')),
        entry.content.trim() !== entry.title.trim() && renderMarkdown(entry.content)))))
  }
  return body
}
async function projectionPreview(params, dirs, route, linkedId) {
  const load = () => api(query('/api/projection-preview', params))
  const wrapper = h('div', { class: 'file-preview' })
  let selectedPath = 'index.md', mode = 'reading', latest = 0
  draw(await load())
  return wrapper

  async function changed() {
    if (route.view === 'memories') refresh(route)
    const request = ++latest
    try {
      const data = await load()
      if (request === latest && wrapper.isConnected) draw(data)
    } catch (error) {
      if (request === latest && wrapper.isConnected) toast(responseError(error))
    }
  }
  function draw(data) {
    const { root, scopeLabel } = data
    const files = linkedId ? data.files.filter((file) => file.linked_from_project_id === linkedId ||
      (file.isIndex && file.entries.some((entry) => entry.linked_from_project_id === linkedId))) : data.files
    const selected = files.find((file) => file.path === selectedPath) || files[0]
    if (!selected) {
      wrapper.replaceChildren(empty('file', '暂无预览文件'))
      return
    }
    const entryCount = new Set(files.flatMap((file) => file.entries.map((entry) => entry.id))).size
    const treePane = h('nav', { class: 'file-tree-pane', 'aria-label': '文件树' },
      h('div', { class: 'file-tree-head' }, icon('folder'), h('div', {},
        h('strong', { class: 'ellipsis', text: scopeLabel, title: scopeLabel }),
        h('span', { text: `${num.format(files.length)} 个文件 · ${num.format(entryCount)} 条记忆` }))))
    const pathBar = h('div', { class: 'file-path-bar', 'aria-label': '当前文件路径' })
    const viewerBody = h('div', { class: 'file-viewer-body' })
    const modes = [['reading', '阅读视图'], ['markdown', 'Markdown 原文']].map(([value, label]) =>
      button(label, () => { mode = value; showFile() }, 'ghost', null, { 'aria-pressed': String(mode === value) }))
    const copyButton = button('复制', () => copy(current.content, '已复制 Markdown 原文'), 'ghost copy-file', 'copy', { title: '复制 Markdown' })
    const viewer = h('section', { class: 'file-viewer', 'aria-label': '文件内容' },
      h('div', { class: 'file-viewer-head' }, pathBar,
        h('div', { class: 'file-preview-controls' }, h('div', { class: 'preview-modes', role: 'group', 'aria-label': '预览模式' }, modes), copyButton)), viewerBody)
    const fileButtons = new Map()
    let current = selected
    function showFile(file = current) {
      current = file
      selectedPath = file.path
      for (const [path, control] of fileButtons) {
        if (path === selectedPath) control.setAttribute('aria-current', 'true')
        else control.removeAttribute('aria-current')
      }
      modes.forEach((control, index) => control.setAttribute('aria-pressed', String(index === Number(mode === 'markdown'))))
      pathBar.title = `${root}/${file.path}`
      const parts = [root, ...file.path.split('/')].flatMap((part, index) => {
        const label = h('code', { class: 'ellipsis', text: part })
        return index === 0 ? [label] : [icon('right'), label]
      })
      pathBar.replaceChildren(icon('file'), ...parts)
      viewerBody.replaceChildren(mode === 'markdown'
        ? h('pre', { class: 'markdown-source', text: file.content })
        : readDocument(file, dirs, (entry) => memoryDrawer(entry, dirs, route, changed)))
      viewerBody.scrollTop = 0
    }
    function renderNode(node) {
      if (node.kind === 'folder') return h('details', { class: 'tree-folder', open: true },
        h('summary', {}, icon('right'), icon('folder'), h('span', { class: 'ellipsis', text: node.name, title: node.name })),
        h('div', { class: 'tree-children' }, [...node.children.values()].map(renderNode)))
      const { file, name } = node
      const countLabel = file.kind === 'members' ? `${file.count} 个项目` : file.isIndex ? `已内联 ${file.count} 条` : `${file.count} 条记忆`
      const control = h('button', {
        type: 'button', class: 'tree-file', title: file.path, 'data-path': file.path, onclick: () => showFile(file),
      }, icon('file'), h('span', { class: 'tree-file-label' }, h('span', { class: 'ellipsis', text: name }),
        file.path !== 'index.md' && file.title !== name && h('small', { class: 'ellipsis', text: file.title, title: file.title })),
      (file.path !== 'index.md' || file.count > 0) && h('span', { class: 'tree-count', text: num.format(file.count), 'aria-label': countLabel }))
      fileButtons.set(file.path, control)
      return control
    }
    treePane.append(h('div', { class: 'file-tree-body' }, renderNode(buildPreviewTree(files, root))))
    showFile(selected)
    wrapper.replaceChildren(treePane, viewer)
  }
}
function filePreviewModal(dirs, projectId, route, linkedId) {
  const modal = openDialog('文件预览', 'file-preview-dialog')
  if (!dirs.projects.length && !dirs.groups.length) {
    modal.body.append(empty('file', '暂无可预览范围', '链接项目目录或创建分组后，可在这里预览 .memory 文件树。'))
    modal.setActions(button('关闭', modal.close))
    return
  }
  const picker = h('select', { 'aria-label': '预览范围' })
  const addOptions = (label, items, prefix) => {
    if (!items.length) return
    const section = h('optgroup', { label })
    for (const item of items) section.append(h('option', { value: `${prefix}:${item.id}`, text: item.name }))
    picker.append(section)
  }
  addOptions('项目', dirs.projects, 'project')
  addOptions('分组', dirs.groups, 'group')
  if (projectId && dirs.byProject.has(projectId)) picker.value = `project:${projectId}`
  const pane = h('div', { class: 'file-preview-modal-pane' })
  let version = 0
  async function load() {
    const request = ++version
    pane.replaceChildren(h('p', { class: 'muted', text: '正在生成文件预览…' }))
    const [type, id] = picker.value.split(':')
    try {
      const preview = await projectionPreview(type === 'project' ? { projectId: id } : { groupId: id }, dirs, route, linkedId)
      if (request !== version || !modal.dialog.open) return
      pane.replaceChildren(preview)
    } catch (error) {
      if (request === version) pane.replaceChildren(notice(responseError(error), 'error'))
    }
  }
  modal.body.append(...(linkedId ? [h('p', { text: `来自 ${dirs.projectName(linkedId)} · 单向只读` })] : [field('选择项目或分组', picker)]), pane)
  modal.setActions(button('关闭', modal.close))
  picker.addEventListener('change', load)
  void load()
}
function evidence(turns) {
  return h('details', { class: 'collapse' }, h('summary', { text: `L3 证据 · ${turns.length} 条` }),
    turns.length ? h('div', {}, turns.map(turnNode)) : h('p', { class: 'muted', text: '暂无可查看的本机证据。' }))
}
function turnNode(turn) {
  const role = roleNames[turn.role] || turn.role || '会话内容'
  const tool = turn.role === 'tool_summary'
  const content = tool ? [...new Set([turn.content, turn.tool_summary].filter(Boolean))].join('\n') : turn.tool_summary
  const provenance = provenanceNames[turn.provenance]
  return h('article', { class: 'turn' }, tile(turn.role === 'user' ? 'user' : tool ? 'terminal' : 'bot', 'small neutral'),
    h('div', {}, h('div', { class: 'turn-meta' }, h('strong', { text: role }),
      provenance && provenance !== role && badge(provenance), h('span', { class: 'muted', text: `#${turn.turn_index}` }), dateLabel(turn.ts)),
    !tool && turn.content && prose(turn.content), content && h('details', { class: 'collapse' }, h('summary', { text: '查看工具摘要' }), prose(content))))
}
function versionHistory(memory) {
  const items = [memory, ...(memory.chain || [])]
  const rows = items.map((item, index) => {
    // Superseding changes the old record's lock version without editing its content.
    const version = item.version - Number(item.status === 'superseded')
    const details = index ? h('details', { class: 'version-entry' }, h('summary', { text: item.title }), prose(item.content))
      : h('span', { class: 'muted', text: '当前查看' })
    return h('li', {}, badge(`v${version}`, index ? '' : 'accent'), details, dateLabel(item.updated_at))
  })
  return h('section', { class: 'memory-section' }, h('h3', { text: '版本记录' }), h('ol', { class: 'versions' }, rows))
}
function memoryDrawer(record, dirs, route, onChange = () => refresh(route)) {
  const modal = openDialog('记忆详情', 'drawer')
  let latest = 0
  const reload = (id, result) => { void load(id, result) }
  const complete = (label) => (result) => {
    writeToast(result, label)
    reload(result.memory.id, result)
    onChange()
  }
  function renderMemory(memory, readonly, result) {
    const metadata = [
      ['作用域', scopeName(memory, dirs)], ['来源', h('div', { class: 'badge-row' }, sourceBadge(memory.source))],
      ['分类', dirs.categories.find(({ id }) => id === memory.category)?.title || memory.category || '—'],
      ...(memory.approved_by ? [['审核来源', labelFor(approvedByLabels, memory.approved_by)]] : []),
      ...(memory.topic ? [['领域专题', memory.topic]] : []), ['更新时间', dateLabel(memory.updated_at)],
      ['记忆 UUID', h('div', { class: 'copy-line' }, h('code', { text: memory.id }), iconButton('复制记忆 UUID', 'copy', () => copy(memory.id)))],
    ]
    if (memory.tags?.length) metadata.push(['标签', h('div', { class: 'badge-row' }, memory.tags.map((tag) => badge(tag)))])
    modal.body.replaceChildren(
      h('div', { class: 'stack' }, h('h2', { class: 'drawer-title', text: memory.title }),
        h('div', { class: 'badge-row' }, badge(labelFor(tierLabels, memory.tier), 'accent'), localityBadge(memory.locality), sourceBadge(memory.source), memoryBadge(memory.status))),
      ...[record.read_only ? notice(`来自项目 ${record.linked_from_project_name} · 单向只读引用`) : readonly && notice('此记忆的所属范围缺少项目关联，目前可查看已加载的内容。'),
        result && notice(result.projectionConflicts?.length ? `操作已保存，有 ${result.projectionConflicts.length} 个投影冲突。` : '操作已保存。'),
        memory.summary && h('p', { class: 'muted', text: memory.summary }), prose(memory.content),
        h('section', { class: 'memory-section' }, h('h3', { text: '元数据' }), h('dl', { class: 'metadata' },
          metadata.map(([label, value]) => h('div', {}, h('dt', { text: label }), h('dd', {}, value))))),
        versionHistory(memory), evidence(memory.evidence || [])].filter(Boolean))
    if (record.read_only || memory.read_only) {
      modal.setActions()
      return
    }
    if (readonly || memory.status !== 'active') {
      modal.setActions(...(memory.status === 'candidate' ? [button('前往审核', () => go('review', memory.id), 'primary', 'review')] : []))
      return
    }
    const targetLocality = memory.locality === 'machine' ? 'portable' : 'machine'
    const copyLabel = `转为${labelFor(localityLabels, targetLocality)}副本`
    const options = { reload: () => reload(memory.id), done: complete('已创建记忆副本') }
    const convert = () => {
      const archiveOriginal = h('input', { type: 'checkbox' })
      modalForm(copyLabel, h('div', { class: 'stack' }, h('p', { class: 'dialog-intro', text: `将「${memory.title}」复制为独立的${labelFor(localityLabels, targetLocality)}记忆。` }),
        h('label', { class: 'check-row' }, archiveOriginal, '同时归档原记忆')), '创建副本',
      () => write(endpoint('memories', memory.id, '/copy-locality'), 'POST', { targetLocality, archiveOriginal: archiveOriginal.checked, expectedVersion: memory.version }), options)
    }
    const archive = () => confirm('归档记忆', `确认归档「${memory.title}」？归档后将停止注入。`, '归档',
      () => write(endpoint('memories', memory.id), 'DELETE', { expectedVersion: memory.version }),
      { reload: () => reload(memory.id), done: complete('记忆已归档') })
    const moveScope = () => {
      const availableTypes = moveScopeLabels.filter(([value]) => scopeOwnerOptions(dirs, value).length &&
        (memory.memory_kind !== 'session_summary' || value === 'project'))
      const type = select(availableTypes, memory.scope_type, { 'aria-label': '目标作用域' })
      const owner = h('select')
      const ownerLabel = h('span')
      const ownerField = h('label', { class: 'field' }, ownerLabel, owner)
      const category = select([['', '请选择核心分类'], ...dirs.categories.map(({ id, title }) => [id, title])], '', { 'aria-label': '核心分类' })
      const categoryField = field('核心分类', category)
      function fillTargets() {
        const current = type.value
        category.required = memory.tier === 'episodic' && current !== 'project'
        categoryField.hidden = !category.required
        ownerField.hidden = current === 'global'
        ownerLabel.textContent = { group: '目标分组', project: '目标项目', template: '目标模板' }[current] || '目标范围'
        setScopeOwner(owner, dirs, current, memory.scope_id)
      }
      type.addEventListener('change', fillTargets)
      fillTargets()
      modalForm('调整级别', h('div', { class: 'stack' }, field('目标作用域', type), ownerField, categoryField,
        h('p', { class: 'field-help', text: '调整到分组或全局后，记忆将固定为核心 L1。原记录会归档，并在新作用域生成独立生效的记忆。' })),
      '确认调整', () => {
        if (!owner.value) throw Error('请选择目标范围。')
        if (category.required && !category.value) throw Error('请选择核心分类。')
        if (type.value === memory.scope_type && owner.value === memory.scope_id) throw Error('目标作用域与当前相同。')
        return write(endpoint('memories', memory.id, '/move-scope'), 'POST', {
          scope_type: type.value, scope_id: owner.value, expectedVersion: memory.version,
          ...(category.required ? { category: category.value } : {}),
        })
      }, { reload: () => reload(memory.id), done: (result) => {
        writeToast(result, '记忆级别已调整')
        reload(result.memory.id, result)
        onChange()
      } })
    }
    modal.setActions(button('归档', archive, 'danger', 'backup'),
      ...(memory.memory_kind === 'session_summary' ? [] : [button(copyLabel, convert, '', 'copy')]),
      button('调整级别', moveScope, '', 'group'),
      button('编辑', () => memoryForm(route, dirs, { memory, done: reload, onChange }), 'primary', 'edit'))
  }
  async function load(id, result) {
    if (!modal.dialog.open) return
    const version = ++latest
    modal.body.replaceChildren(h('p', { class: 'muted', text: '正在加载记忆…' }))
    modal.setActions()
    try {
      const { memory } = await api(endpoint('memories', id))
      if (modal.dialog.open && latest === version) renderMemory(memory, false, result)
    } catch (error) {
      if (!modal.dialog.open || latest !== version) return
      if (id === record.id && error.status === 400 && error.message.includes('configured project context')) renderMemory(record, true)
      else modal.body.replaceChildren(notice(responseError(error), 'error'), actions(button('重新加载', () => reload(id), '', 'refresh')))
    }
  }
  reload(record.id)
}

async function sessionsPage(route) {
  const dirs = await loadDirectory()
  if (route.id) {
    const { session, turns, summary } = await api(endpoint('sessions', route.id))
    const title = session.title || '未命名会话'
    const meta = [sourceNames[session.source_agent] || session.source_agent || '未知 Agent', dirs.projectName(session.project_id),
      `${num.format(session.turn_count)} 轮`, `最近活跃 ${fmt(session.last_event_at)}`].join(' · ')
    return resultPage([pageHead(title, meta, [], ['返回对话归档', () => go('sessions')]), h('div', { class: 'section-stack' },
      panel(panelHead('自动摘要', '', badge('情景 L2', 'accent')), h('div', { class: 'panel-body summary-body' },
        summary ? prose(summary.content) : h('p', { class: 'muted', text: '此会话暂无自动摘要。' }))),
      panel(panelHead('对话时间线', '', badge('L3')), turns.length ? h('div', { class: 'timeline' }, turns.map(turnNode))
        : empty('chat', '暂无对话内容')))], title)
  }
  const projectId = dirs.byProject.has(state.sessionProject) ? state.sessionProject : ''
  const { sessions } = await api(query('/api/sessions', { projectId }))
  const project = select([['', '全部项目'], ...dirs.projects.map((p) => [p.id, p.name])], projectId, { 'aria-label': '筛选项目', onchange: () => {
    state.sessionProject = project.value
    refresh(route)
  } })
  const rows = sessions.map((session) => {
    const open = () => go('sessions', session.id)
    const projectName = dirs.projectName(session.project_id)
    return reachableRow(open, [h('div', { class: 'identity' }, tile('chat', 'small neutral'), textLink(session.title || '未命名会话', open)),
      sourceNames[session.source_agent] || session.source_agent || '—', h('span', { class: 'ellipsis', text: projectName, title: projectName }),
      `${num.format(session.turn_count)} 轮`, dateLabel(session.last_event_at)])
  })
  return resultPage([pageHead('对话归档', '浏览本机 Agent 会话、自动摘要与对话时间线。'),
    panel(panelHead('本机会话', `${num.format(sessions.length)} 条会话`, actions(project)), rows.length
      ? table([['会话标题', 38], ['来源 Agent', 17], ['项目', 18], ['轮次数', 10], ['最近活跃', 17]], rows)
      : empty('chat', '暂无对话归档', '选定范围内没有已收集的本机会话。'))])
}
function diffContent(before, after) {
  const old = before.split('\n')
  const next = after.split('\n')
  const width = next.length + 1
  const height = old.length + 1
  if (width * height > 160000) return [prose(before), prose(after)]
  const lengths = new Uint32Array(width * height)
  for (let i = old.length - 1; i >= 0; i--) {
    for (let j = next.length - 1; j >= 0; j--) {
      const pos = i * width + j
      lengths[pos] = old[i] === next[j] ? 1 + lengths[pos + width + 1] : Math.max(lengths[pos + width], lengths[pos + 1])
    }
  }
  const removed = []
  const added = []
  let i = 0
  let j = 0
  const line = (content, kind) => h('span', { class: kind ? `diff-${kind}` : undefined, text: content || '\u00a0' })
  while (i < old.length || j < next.length) {
    if (i < old.length && j < next.length && old[i] === next[j]) {
      removed.push(line(old[i++]))
      added.push(line(next[j++]))
    } else if (i < old.length && (j === next.length || lengths[(i + 1) * width + j] >= lengths[i * width + j + 1])) removed.push(line(old[i++], 'removed'))
    else added.push(line(next[j++], 'added'))
  }
  return [h('div', { class: 'diff-lines' }, removed), h('div', { class: 'diff-lines' }, added)]
}
async function reviewPage(route) {
  const [{ candidates }, dirs] = await Promise.all([api('/api/candidates'), loadDirectory()])
  const selected = candidates.find((item) => item.id === route.id) || candidates[0]
  const count = () => { pendingVersion++; setPending(candidates.length) }
  const head = pageHead('待审核', '审阅候选记忆与修订提案，决定哪些内容进入记忆库。')
  if (!selected) return resultPage([head, panel(empty('review', '暂无待审核内容', '新的记忆提案会在这里等待审核。'))], undefined, count)
  const list = panel(panelHead('待审核', `${num.format(candidates.length)} 条提案`), h('ul', { class: 'review-list' }, candidates.map((item) => {
    const open = () => go('review', item.id)
    return h('li', {}, h('div', { class: `review-row${item.id === selected.id ? ' active' : ''}`, onclick: (event) => { if (!event.target.closest('button')) open() } },
      h('div', {}, textLink(item.title, open), h('small', { class: 'ellipsis', title: scopeName(item, dirs), text: scopeName(item, dirs) })), icon('right')))
  })))
  const isRevision = Boolean(selected.supersedes_id)
  const picker = select(localityLabels, selected.locality)
  const reviewScopes = scopeTypeLabels.filter(([type]) => scopeOwnerOptions(dirs, type).length)
  const targetType = select(reviewScopes, selected.scope_type, { 'aria-label': '目标级别' })
  const targetOwner = h('select', { 'aria-label': '目标范围' })
  function fillTargetOwner() {
    setScopeOwner(targetOwner, dirs, targetType.value, selected.scope_id)
    targetOwner.disabled = targetType.value === 'global'
  }
  targetType.addEventListener('change', fillTargetOwner)
  fillTargetOwner()
  const target = () => isRevision
    ? { scopeType: selected.scope_type, scopeId: selected.scope_id, locality: selected.locality, replacesId: selected.supersedes_id }
    : { scopeType: targetType.value, scopeId: targetOwner.value, locality: picker.value }
  const taxonomy = taxonomyFields(dirs, selected, target, [picker, targetType, targetOwner])
  const message = h('div', { class: 'stack', hidden: true })
  const approve = button('批准', () => review('approve'), 'primary', 'check')
  const reject = button('拒绝', () => review('reject'), 'danger', 'close')
  let saving = false
  const setControls = (disabled) => {
    taxonomy.setDisabled(disabled)
    picker.disabled = disabled
    if (!isRevision) {
      targetType.disabled = disabled
      targetOwner.disabled = disabled || targetType.value === 'global'
    }
  }
  async function review(action) {
    if (saving) return
    saving = true
    approve.disabled = true
    reject.disabled = true
    setControls(true)
    await runReview()
    approve.disabled = false
    reject.disabled = false
    setControls(false)
    saving = false
    function runReview() {
      const payload = { action, expectedVersion: selected.version }
      if (action === 'approve') {
        Object.assign(payload, taxonomy.fields())
        if (!isRevision) Object.assign(payload, { scope_type: targetType.value, scope_id: targetOwner.value, locality: picker.value })
      }
      return write(endpoint('candidates', selected.id, '/review'), 'POST', payload).then((result) => {
        writeToast(result, action === 'approve' ? '提案已批准' : '提案已拒绝')
        if (state.route !== route) { void refreshPending(); return }
        const index = candidates.indexOf(selected)
        go('review', (candidates[index + 1] || candidates[index - 1])?.id)
      }).catch((error) => {
        if (!message.isConnected) return
        message.replaceChildren(...errorWithReload(error, () => refresh(route)).filter(Boolean))
        message.hidden = false
      })
    }
  }
  const [before, after] = selected.target ? diffContent(selected.target.content, selected.content) : [notice('当前版本已不可查看。'), prose(selected.content)]
  const comparison = isRevision ? h('div', { class: 'diff' },
    h('div', {}, h('h3', { text: '当前版本' }), before), h('div', {}, h('h3', { text: '修订提案' }), after)) : after
  const detail = panel(h('div', { class: 'review-detail stack' },
    h('div', { class: 'badge-row' }, badge(isRevision ? '修订' : '新提案', 'accent'), badge(scopeName(selected, dirs)), localityBadge(selected.locality), dateLabel(selected.created_at)),
    h('h2', { text: selected.title }), selected.summary && h('p', { class: 'muted', text: selected.summary }), comparison, evidence(selected.evidence || []), message),
  h('div', { class: 'review-actions' },
    isRevision ? h('span', { class: 'field-help', text: '修订沿用原记忆的所属范围和存储方式。' })
      : h('div', { class: 'review-fields' }, field('批准后存储为', picker), field('目标级别', targetType), field('目标范围', targetOwner)),
    taxonomy.node, actions(reject, approve)))
  return resultPage([head, h('div', { class: 'review-layout' }, list, detail)], undefined, count)
}

function switchInput(checked, label) {
  return h('input', { type: 'checkbox', class: 'switch', role: 'switch', checked, 'aria-label': label })
}
function showMcp(agent, snippet) {
  const toml = typeof agent.mcpSnippet.toml === 'string'
  const yaml = typeof agent.mcpSnippet.yaml === 'string'
  const format = toml ? 'TOML' : yaml ? 'YAML' : 'JSON'
  const text = toml ? agent.mcpSnippet.toml : yaml ? agent.mcpSnippet.yaml : JSON.stringify(agent.mcpSnippet, null, 2)
  const modal = openDialog(`${agent.name} 配置预览`)
  modal.body.append(h('h3', { text: yaml ? 'Cordis 插件配置 · YAML' : `MCP 配置 · ${format}` }), pathLabel(agent.mcpPath), h('pre', { class: 'code-block', text }),
    yaml && h('p', { text: '运行 ghostmem init --agents dsh 安装插件和配置。' }),
    h('h3', { text: '唤醒引导片段' }), h('pre', { class: 'code-block', text: snippet }))
  modal.setActions(button(yaml ? '复制 YAML' : '复制 MCP', () => copy(text)), button('复制引导片段', () => copy(snippet), 'primary'))
}
function instructionPreviewDialog(global, project) {
  const modal = openDialog('预览说明内容', 'modal instruction-preview-dialog')
  modal.body.append(h('div', { class: 'instruction-preview-grid' },
    h('section', { class: 'stack' }, h('h3', { text: '系统级全局指令' }), h('pre', { class: 'code-block', text: global })),
    h('section', { class: 'stack' }, h('h3', { text: '项目 AGENTS.md' }), project
      ? h('pre', { class: 'code-block', text: project })
      : notice('链接一个可投影的项目后，这里会显示包含当前核心工作偏好的说明。'))))
  modal.setActions(button('关闭', modal.close))
}
function clientRollbackDialog(title, backups, done) {
  const modal = openDialog(title)
  const message = h('div', { hidden: true })
  const labels = { install: '接入', uninstall: '移除', instructions: '配置引导' }
  const restoreButtons = []
  modal.body.append(h('p', { class: 'dialog-intro', text: '还原所选备份中的文件内容和权限，并移除当时新建的文件。' }), message,
    ...backups.map((backup) => {
      const restore = button('还原此备份', async () => {
        restoreButtons.forEach((item) => { item.disabled = true })
        message.hidden = true
        try {
          const result = await write('/api/clients/rollback', 'POST', { backupId: backup.id })
          modal.close()
          done(result)
        } catch (error) {
          message.replaceChildren(notice(responseError(error), 'error'))
          message.hidden = false
          message.scrollIntoView({ block: 'nearest' })
        } finally { restoreButtons.forEach((item) => { item.disabled = false }) }
      })
      restoreButtons.push(restore)
      return h('div', { class: 'client-backup' }, h('div', { class: 'client-backup-head' },
        h('div', {}, h('strong', { text: backup.agentId === 'mode' ? '切换告知方式' : labels[backup.action] }), ' · ', dateLabel(backup.createdAt)), restore),
      h('code', { class: 'muted', text: backup.id }), backup.files.map(({ path }) => pathLabel(path)))
    }))
  modal.setActions(button('关闭', modal.close))
}
async function agentsPage(route) {
  const [clients, configured] = await Promise.all([api('/api/clients'), api('/api/config')])
  const { agents, backups, projectAgentsMd, instructionSnippet, instructionMode, instructionLanguage = 'en', projectInstructionPreview } = clients
  const symbols = { 'claude-code': 'sparkle', 'gemini-cli': 'bolt', 'codex-cli': 'terminal', opencode: 'code', pi: 'bot', zcode: 'code',
    antigravity: 'diagonal', cursor: 'code', vscode: 'code', 'claude-desktop': 'machine', 'deepseek-harness': 'bot' }
  const projectMode = instructionMode === 'project'
  const eligibleProjects = projectAgentsMd.filter(({ gitMode }) => gitMode !== 'mcp-only')
  const enabledProjects = eligibleProjects.filter(({ hasBlock }) => hasBlock).length
  const agentsWithInstructions = agents.filter((agent) => agent.mcpInstalled && agent.globalInstructionsInstalled).length
  const toggles = []
  const agentHookControls = []
  let hash = configured.configHash
  let hooksEnabled = configured.config.hooks.enabled
  const agentHooks = { ...(configured.config.hooks.agents || {}) }
  const message = h('div', { class: 'stack', hidden: true })
  const reload = () => refresh(route)
  const feedback = (label) => ({ reload, done(result) {
    const status = result.backupId ? `${label} · 已创建备份` : label
    toast([status, ...(result.warnings || [])].join('\n'))
    if (state.route === route) reload()
  } })
  const rolledBack = feedback('已还原客户端备份').done
  const masterBadge = badge('', '')
  const pausedNotice = notice('Hook 记忆注入与会话捕获已暂停。打开总开关后恢复。', 'warn')
  function syncHookVisuals(busy = false) {
    masterBadge.className = `badge ${hooksEnabled ? 'ok' : 'warn'}`
    const masterText = masterBadge.firstChild
    if (masterText) {
      const label = hooksEnabled ? '已开启' : '已全局暂停'
      masterText.textContent = label
      masterText.title = label
    }
    pausedNotice.hidden = hooksEnabled
    for (const input of toggles) input.disabled = busy
    for (const item of agentHookControls) {
      const perAgentOn = agentHooks[item.agent.id] !== false
      if (item.toggle) item.toggle.disabled = busy || !hooksEnabled
      let text = 'Hook 未安装'
      if (item.agent.hooksInstalled) {
        if (!hooksEnabled) text = 'Hook 已暂停'
        else if (!perAgentOn) text = 'Hook 已关闭'
        else text = item.agent.id === 'codex-cli' ? '已安装 · 在 /hooks 中确认信任' : 'Hook 已安装'
      } else if (item.agent.mcpInstalled && item.agent.id !== 'vscode') {
        text = '重新接入以安装 Hook'
      }
      item.hookStatus.textContent = text
    }
  }
  function hookToggle(checked, label, settings, onSynced) {
    const toggle = switchInput(checked, label)
    toggles.push(toggle)
    toggle.addEventListener('change', async () => {
      const enabled = toggle.checked
      syncHookVisuals(true)
      message.hidden = true
      try {
        const result = await write('/api/config', 'PATCH', { hooks: settings(enabled), expectedConfigHash: hash })
        hash = result.configHash
        onSynced(enabled)
        writeToast(result, `${label}已${enabled ? '启用' : '关闭'}`)
      } catch (error) {
        toggle.checked = !enabled
        message.replaceChildren(...errorWithReload(error, reloadOnConflict(route)).filter(Boolean))
        message.hidden = false
      } finally { syncHookVisuals(false) }
    })
    return toggle
  }
  const global = hookToggle(hooksEnabled, 'Hooks 总开关', (enabled) => ({ enabled }), (enabled) => { hooksEnabled = enabled })
  const modeBackups = backups.filter(({ agentId, files }) => agentId === 'mode' || agentId === 'project'
    || files.some(({ path }) => projectAgentsMd.some(({ agentsMdPath }) => path === agentsMdPath)))
  const choices = [
    { mode: 'global', symbol: 'shield',
      description: '在 Agent 的全局指令中引导读取 .memory/index.md，保持项目文件原样。',
      status: `当前生效 · 已写入 ${num.format(agentsWithInstructions)} 个 Agent`,
      change: '将备份并移除已链接项目中的 GhostMem 指令区块，为已接入的 Agent 写入系统级全局指令。' },
    { mode: 'project', symbol: 'file',
      description: '在已链接项目的 AGENTS.md 中自动维护六条记忆指引、项目和所属分组。',
      status: `当前生效 · 已同步 ${enabledProjects}/${eligibleProjects.length} 个项目`,
      change: '将备份并移除系统级 GhostMem 指令区块，在已链接且启用投影的项目中写入 AGENTS.md 受管区块。' },
  ]
  const radios = []
  const modeCards = choices.map(({ mode, symbol, description, status, change }) => {
    const title = instructionModeName(mode)
    const input = h('input', { type: 'radio', name: 'instruction-mode', value: mode, checked: instructionMode === mode,
      'aria-label': title })
    radios.push(input)
    input.addEventListener('change', () => {
      // Keep the saved selection until the server confirms the change.
      for (const radio of radios) radio.checked = radio.value === instructionMode
      modalForm(`切换至${mode === 'global' ? '系统级全局指令' : '项目 AGENTS.md'}`,
        h('div', { class: 'stack' }, h('p', { class: 'dialog-intro', text: change }),
          h('p', { class: 'muted', text: '本次配置与文件变更会合并为一份可回滚的备份。' })), '确认切换',
        () => write('/api/clients/mode', 'POST', { mode, expectedConfigHash: hash }), feedback('已切换告知方式'))
    })
    return h('label', { class: 'instruction-mode-card' }, input,
      h('div', { class: 'instruction-mode-title' }, tile(symbol, 'small'), h('strong', { text: title }),
        h('span', { class: 'mode-indicator', 'aria-hidden': 'true' }, icon('check'))),
      h('p', { text: description }), h('div', { class: 'instruction-status' },
        instructionMode === mode && [h('span', { class: 'status-dot' }), status]))
  })

  function card(agent) {
    const post = (action) => write(endpoint('clients', agent.id, `/${action}`), 'POST', {})
    const access = switchInput(agent.mcpInstalled, `${agent.name} 接入`)
    access.addEventListener('change', async () => {
      if (!access.checked) {
        access.checked = true
        confirm(`关闭接入 · ${agent.name}`, 'GhostMem 会先备份相关文件，再移除本 Agent 的 GhostMem MCP 条目、受管 Hook 和专用的全局指令区块。',
          '确认关闭', () => post('uninstall'), feedback('已关闭接入'))
        return
      }
      access.disabled = true
      try {
        const result = await post('install')
        feedback('已接入').done(result)
        access.checked = result.agents.some(({ id, mcpInstalled }) => id === agent.id && mcpInstalled)
      } catch (error) {
        access.checked = false
        toast(responseError(error))
      } finally { access.disabled = false }
    })
    const rollback = button('回滚', (event) => runAction(event, () => api(query('/api/clients', { agentId: agent.id })),
      ({ backups }) => clientRollbackDialog(`回滚 · ${agent.name}`, backups, rolledBack)), 'ghost', undefined, { disabled: !agent.backupsCount })
    const preview = button('预览', () => showMcp(agent, projectMode ? projectInstructionPreview ?? instructionSnippet : instructionSnippet),
      'ghost', undefined, { title: '配置预览', 'aria-label': `${agent.name} 配置预览` })
    const sharedHook = agent.id === 'vscode' && agent.mcpInstalled && !agent.hooksInstalled
    const hookStatus = agent.supportsHooks ? h('span') : null
    const capture = ['claude-code', 'gemini-cli', 'codex-cli'].includes(agent.id)
    const hookLabel = capture ? '记忆注入与会话捕获' : '记忆注入'
    const toggle = agent.mcpInstalled && agent.hooksInstalled && hookToggle(agentHooks[agent.id] !== false,
      `${agent.name} ${hookLabel}`, (enabled) => ({ agents: { [agent.id]: enabled } }), (enabled) => { agentHooks[agent.id] = enabled })
    if (hookStatus) agentHookControls.push({ agent, hookStatus, toggle })
    const useGlobalFile = !projectMode && agent.globalInstructionsPath
    const wakeUp = projectMode ? (enabledProjects ? '项目指令' : '项目指令待同步')
      : useGlobalFile ? (agent.globalInstructionsInstalled ? '全局指令' : '全局指令待写入') : '内置指引'
    const capability = agent.supportsHooks ? 'MCP + Hook' : '仅 MCP'
    const status = agent.mcpInstalled ? ['connected', '已接入'] : agent.detected ? ['detected', '已检测'] : ['undetected', '未检测']
    const details = agent.mcpInstalled
      ? ['MCP 已配置', hookStatus && [' · ', hookStatus], ' · ', wakeUp] : [capability, ' · 未接入']
    return h('article', { class: 'agent-card', 'data-agent': agent.id },
      h('div', { class: 'agent-head' }, tile(symbols[agent.id] || 'terminal', `agent-symbol ${agent.mcpInstalled ? '' : 'neutral'}`),
        h('div', { class: 'agent-name' }, h('h3', { class: 'ellipsis', text: agent.name, title: agent.name }),
          h('span', { class: `agent-state ${status[0]}` }, h('span', { class: 'status-dot' }), status[1])),
        h('label', { class: 'switch-row agent-access-toggle', title: `${agent.name} 接入` }, access)),
      h('div', { class: 'agent-body' }, h('div', { class: 'agent-capability' }, details),
        h('div', { class: 'agent-target-path' }, pathLabel(useGlobalFile || agent.mcpPath))),
      h('div', { class: 'agent-foot' }, toggle ? h('label', { class: 'switch-row', title: hookLabel }, 'Hook 注入', toggle)
        : h('span', { class: 'agent-protocol', text: agent.supportsHooks ? 'MCP + Hook' : 'MCP' }),
      h('div', { class: 'agent-actions' }, sharedHook && button('启用 Copilot 注入', () =>
        confirm('启用共享 Copilot 钩子', 'VS Code 和 Copilot CLI 共用此钩子。两者都会在会话开始时收到已授权项目的记忆。',
          '启用', () => write(endpoint('clients', agent.id, '/copilot-hook'), 'POST', {}), feedback('已启用共享注入')), 'ghost'), rollback, preview)))
  }
  const languageSelect = select([
    ['en', '指令语言：English（默认）'],
    ['zh', '指令语言：中文'],
  ], instructionLanguage, { 'aria-label': '指令语言' })
  languageSelect.addEventListener('change', async () => {
    const nextLang = languageSelect.value
    languageSelect.disabled = true
    message.hidden = true
    try {
      const result = await write('/api/clients/language', 'POST', { language: nextLang, expectedConfigHash: hash })
      hash = result.configHash
      feedback(`指令语言已切换为${nextLang === 'zh' ? '中文' : 'English'}`).done(result)
    } catch (error) {
      languageSelect.value = instructionLanguage
      message.replaceChildren(...errorWithReload(error, reloadOnConflict(route)).filter(Boolean))
      message.hidden = false
    } finally { languageSelect.disabled = false }
  })
  const cards = agents.map(card)
  syncHookVisuals()
  return resultPage([pageHead('Agent 接入', null, [button('重新检测', reload, '', 'refresh')]),
    h('div', { class: 'section-stack agent-access' }, message,
      h('section', { class: 'agent-section' }, h('div', { class: 'agent-section-head' },
        h('h2', { id: 'instruction-mode-heading' }, h('span', { class: 'section-index', text: '01' }), '选择告知方式'), actions(
          languageSelect,
          button('预览说明', () => instructionPreviewDialog(instructionSnippet, projectInstructionPreview), '', 'file'),
          modeBackups.length > 0 && button('回滚记录', () => clientRollbackDialog('切换记录回滚', modeBackups, rolledBack), '', 'backup'))),
      h('div', { class: 'instruction-mode-grid', role: 'radiogroup', 'aria-labelledby': 'instruction-mode-heading' }, modeCards)),
      h('section', { class: 'agent-section' }, h('h2', {}, h('span', { class: 'section-index', text: '02' }), '选择接入的 Agent'),
        h('label', { class: 'panel switch-panel hook-control' }, tile('bolt', 'small neutral'), h('div', { class: 'hook-control-label' },
          h('strong', { text: 'Hook 运行总开关' }), h('small', { text: '仅影响 Claude Code / Gemini CLI / Codex CLI' })), actions(masterBadge, global)),
        pausedNotice, h('div', { class: 'agent-grid' }, cards)))])
}
function settingsRow(title, description, control, tag = 'div') {
  return h(tag, { class: 'settings-row' }, h('div', {}, h('strong', { text: title }), description && h('p', { text: description })), control)
}
function workspaceImport(configHash, route) {
  const modal = openDialog('导入便携包', 'modal workspace-import')
  const file = h('input', { type: 'file', accept: '.json,application/json' })
  const policy = select([['skip', '跳过冲突'], ['update', '更新同 ID 记忆']], 'skip')
  const output = h('div', { class: 'stack import-results', 'aria-live': 'polite' })
  const message = h('div', { role: 'alert' })
  const allowLinks = h('input', { type: 'checkbox' })
  const linkConfirmation = h('label', { class: 'check-row import-link-confirmation', hidden: true }, allowLinks,
    '我确认建立上述单向项目引用，并开放所列可移植和本机核心记忆。')
  const limit = 1024 * 1024
  const tooLarge = '文件或请求超过 1 MiB，请使用 ghostmem import <file>。'
  let preview, request, busy = false
  function updateButtons() {
    file.disabled = policy.disabled = allowLinks.disabled = busy
    previewButton.disabled = busy || !file.files.length
    applyButton.disabled = busy || preview?.canApply !== true || (preview.projectLinksAdded > 0 && !allowLinks.checked)
  }
  function clear() {
    preview = request = undefined
    allowLinks.checked = false
    linkConfirmation.hidden = true
    output.replaceChildren()
    message.replaceChildren()
    updateButtons()
  }
  function showReport(report) {
    const { workspace, conflicts } = report
    const counts = [['templates', '模板'], ['groups', '分组'], ['projects', '项目'], ['memories', '记忆']]
    const columns = [['created', '新建'], ['updated', '更新'], ['unchanged', '未变更'], ['deduplicated', '去重'], ['skipped', '跳过']]
    const table = h('table', { class: 'import-counts' },
      h('thead', {}, h('tr', {}, h('th', { scope: 'col', text: '类型' }), columns.map(([, label]) => h('th', { scope: 'col', text: label })))),
      h('tbody', {}, counts.map(([key, label]) => h('tr', {}, h('th', { scope: 'row', text: label }),
        columns.map(([column]) => h('td', { text: String(report[key][column]) }))))))
    const relationships = (label, entries) => entries.length && h('details', {},
      h('summary', { text: `${label}（${entries.length}）` }), h('ul', {}, entries.map(({ targetId, addedId }) =>
        h('li', { text: `${targetId} → ${addedId}` }))))
    output.replaceChildren(notice(`工作区 V${report.bundleVersion} · ${workspace.sourceId} → ${workspace.targetId} · ${workspace.matches ? '匹配' : '不匹配'}`,
      workspace.allowed ? 'info' : 'error'), table)
    for (const item of [relationships('新增分组成员关系', report.memberships), relationships('新增模板引用', report.references)]) {
      if (item) output.append(item)
    }
    if (report.topicWarnings.length) output.append(h('details', {},
      h('summary', { text: `领域专题建议（${report.topicWarnings.length} 条，可原样导入）` }),
      h('ul', { class: 'import-conflicts' }, report.topicWarnings.map(({ memoryId, message }) =>
        h('li', { text: `${memoryId} · ${message}` })))))
    linkConfirmation.hidden = !report.projectLinksAdded
    if (report.projectLinksAdded) output.append(h('section', { class: 'stack' },
      h('h3', { text: `新增项目引用（${report.projectLinksAdded}）` }),
      h('ul', { class: 'import-conflicts' }, report.projectLinks.map((link) => h('li', {},
        h('strong', { text: `${link.sourceName}（${link.sourceExists ? '本地已有' : '新建'}） → ${link.targetName}（${link.targetExists ? '本地已有' : '新建'}）` }),
        h('span', { text: `将开放 ${link.coreCount} 条核心记忆 · 可移植 ${link.portableCount} 条 · 本机 ${link.machineCount} 条 · 本地已有 ${link.existingCoreCount} 条` })))),
      linkConfirmation))
    const otherConflicts = conflicts.filter(({ code }) => code !== 'project_links_confirmation_required')
    if (otherConflicts.length) output.append(h('ul', { class: 'import-conflicts' }, otherConflicts.map(({ blocking, code, entity, sourceId, targetId }) =>
      h('li', {}, h('strong', { class: blocking ? 'import-blocking' : '', text: blocking ? '阻止导入' : '非阻止冲突' }),
        h('span', { text: `${code} · ${entity} ${sourceId}${targetId ? ` → ${targetId}` : ''}` })))))
  }
  async function submit(dryRun, confirming = false) {
    if (busy || (!dryRun && applyButton.disabled)) return
    busy = true
    const previousImpact = preview?.projectLinksImpactHash
    message.replaceChildren()
    if (dryRun && !confirming) {
      preview = request = undefined
      allowLinks.checked = false
      output.replaceChildren()
    }
    updateButtons()
    try {
      if (dryRun) {
        const selected = file.files[0]
        if (!selected || !selected.name.toLowerCase().endsWith('.json')) throw Error('请选择 .json 便携包。')
        if (selected.size > limit) throw Error(tooLarge)
        let bundle
        try { bundle = JSON.parse(await selected.text()) } catch { throw Error('文件包含无效的 JSON。') }
        request = { bundle, onConflict: policy.value, expectedConfigHash: configHash, allowProjectLinks: confirming && allowLinks.checked }
      }
      const body = { ...request, dryRun, ...(dryRun ? {} : { expectedConfigHash: preview.configHash, expectedPlanHash: preview.planHash }) }
      if (new TextEncoder().encode(JSON.stringify(body)).length > limit) throw Error(tooLarge)
      const result = await write('/api/import', 'POST', body)
      if (!modal.dialog.open) return
      if (dryRun) {
        preview = result
        if (confirming && previousImpact !== result.projectLinksImpactHash) {
          allowLinks.checked = false
          message.append(notice('项目引用的影响已变化，请查看并重新确认。', 'warn'))
        }
        showReport(result)
      } else {
        modal.close()
        const projection = result.projection.status
        toast(projection === 'conflict' ? `导入完成，有 ${result.projection.conflicts} 个投影冲突。` :
          projection === 'pending' ? '导入完成，投影待同步。' : '导入完成。')
        refresh(route)
      }
    } catch (error) {
      if (!modal.dialog.open) return
      preview = undefined
      allowLinks.checked = false
      if (error.report) showReport(error.report)
      const text = error.status === 413 ? tooLarge : error.status === 409 ?
        (error.report && !error.report.canApply ? '导入已被冲突阻止。' : '目标数据已变化，请重新预览。') : error.message
      message.append(notice(text, 'error'))
      if (error.status === 409) {
        try { configHash = (await api('/api/config')).configHash } catch { /* reopening settings can refresh the configuration */ }
      }
    } finally { busy = false; updateButtons() }
  }
  const previewButton = button('预览变更', () => submit(true))
  const applyButton = button('确认导入', () => submit(false), 'primary')
  file.addEventListener('change', clear)
  policy.addEventListener('change', clear)
  allowLinks.addEventListener('change', () => {
    if (allowLinks.checked) void submit(true, true)
    else updateButtons()
  })
  modal.body.append(field('便携包（JSON）', file), field('冲突策略', policy), message, output)
  modal.setActions(button('取消', modal.close), previewButton, applyButton)
  updateButtons()
}
const importStatuses = { draft: '草稿', queued: '排队中', scanning: '扫描中', review: '待审阅', done: '已入库', canceled: '已取消', failed: '失败', expired: '已过期' }
const importStatusTone = { draft: '', queued: 'accent', scanning: 'accent', review: 'warn', done: 'ok', canceled: '', failed: 'error', expired: '' }
function formatBytes(bytes) {
  if (!bytes) return '0 B'
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1).replace(/\.0$/, '') + ' KB'
  return (bytes / (1024 * 1024)).toFixed(2).replace(/\.?0+$/, '') + ' MB'
}
function agentLabel(agent) {
  if (agent.selection === 'auto') return agent.current ? agent.current + ' · 自动' : '无可用 CLI'
  return agent.selection + (agent.current ? '' : ' · 不可用')
}
function agentTooltip(agent) {
  return agent.providers.map(item => item.provider + '：' + (item.available ? '可用' + (item.version ? ' (' + item.version + ')' : '')
    : item.reason === 'agent_unavailable' ? '未安装' : '预检失败')).join('\n')
}
function agentChecks(agent) {
  return actions(...agent.providers.map(item => badge(item.provider + ' · ' + (item.available ? '可用' : item.reason === 'agent_unavailable' ? '未安装' : '预检失败'), item.available ? 'ok' : '')))
}
async function importDigest(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}
async function uploadDocuments(files, options, post) {
  for (const file of files) {
    if (!file.size || file.size > options.maxFile) throw Error('文件大小须在 1 字节至 5 MiB 之间。')
    const bytes = new Uint8Array(await file.arrayBuffer())
    const { fileId } = await post('files', { name: file.name, size: file.size, sha256: await importDigest(bytes) })
    for (let offset = 0; offset < bytes.length; offset += options.maxChunk) {
      const chunk = bytes.subarray(offset, offset + options.maxChunk)
      const data = chunk.toBase64 ? chunk.toBase64() : btoa(Array.from(chunk, byte => String.fromCharCode(byte)).join(''))
      await post('chunks', { fileId, offset, data, sha256: await importDigest(chunk) })
    }
  }
}
function importDropzone(onFiles) {
  const input = h('input', { type: 'file', multiple: true, accept: '.md,.mdx,.txt,.rst,.adoc,.org', hidden: true,
    onchange: () => { if (input.files.length) onFiles([...input.files]); input.value = '' } })
  const zone = h('div', {
    class: 'import-dropzone', role: 'button', tabindex: '0',
    onclick: () => input.click(),
    onkeydown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); input.click() } },
    ondragover: event => { event.preventDefault(); zone.classList.add('drag-over') },
    ondragleave: event => { if (!zone.contains(event.relatedTarget)) zone.classList.remove('drag-over') },
    ondrop: event => {
      event.preventDefault()
      zone.classList.remove('drag-over')
      const files = [...(event.dataTransfer?.files || [])]
      if (files.length) onFiles(files)
    },
  },
  h('span', { class: 'import-drop-icon' }, icon('upload')),
  h('strong', { text: '拖拽文档到这里，或点击选择文件' }),
  h('span', { class: 'import-drop-hint', text: '支持 .md、.mdx、.txt、.rst、.adoc、.org · 单文件 ≤ 5 MiB，总计 ≤ 20 MiB' }),
  input)
  return zone
}
function importSource(options, actionsApi) {
  const preset = state.importPreset
  state.importPreset = null
  const types = [...scopeTypeLabels, templateScope].filter(([type]) => scopeOwnerOptions(options, type).length)
  const initialScope = preset && types.some(([type]) => type === preset.scope_type) ? preset.scope_type : types[0][0]
  const scope = select(types, initialScope, { 'aria-label': '目标作用域' })
  const owner = h('select', { 'aria-label': '所属范围' })
  const locality = select(localityLabels, 'portable', { 'aria-label': '存储方式' })
  const updateScope = () => {
    setScopeOwner(owner, options, scope.value)
    locality.disabled = scope.value !== 'project'
    if (locality.disabled) locality.value = 'portable'
  }
  scope.onchange = updateScope
  updateScope()
  if (preset && preset.scope_type === scope.value && [...owner.options].some(opt => opt.value === preset.scope_id))
    owner.value = preset.scope_id
  const target = () => ({ scope_type: scope.value, scope_id: owner.value, locality: locality.value })

  const targetBar = h('div', { class: 'import-target-bar' },
    h('span', { class: 'import-target-label', text: '写入目标' }),
    h('div', { class: 'import-target-controls' }, scope, owner, locality))

  let mode = state.importMode === 'directory' ? 'directory' : 'upload'
  const queued = []
  const fileChips = h('div', { class: 'import-file-list' })
  const paste = h('textarea', { class: 'import-paste-input', placeholder: '也可直接粘贴笔记、设计稿或 Markdown 片段…', rows: 5 })
  const uploadPrimary = button('开始提取记忆', () => actionsApi.quickUpload(target(), [...queued], paste.value), 'primary', 'sparkle')
  const finderBtn = button('用 Finder 拖入', () => actionsApi.openFinderStaging(target()), 'ghost', 'folder')
  function refreshUploadState() {
    fileChips.replaceChildren(...queued.map((file, index) => h('span', { class: 'import-file-chip' },
      icon('file'), h('span', { class: 'ellipsis', text: file.name, title: file.name }),
      h('small', { text: formatBytes(file.size) }),
      h('button', { type: 'button', class: 'chip-remove', 'aria-label': '移除 ' + file.name, onclick: () => { queued.splice(index, 1); refreshUploadState() } }, icon('close')))))
    fileChips.hidden = !queued.length
    const hasText = Boolean(paste.value.trim())
    const count = queued.length + (hasText ? 1 : 0)
    uploadPrimary.disabled = !count || !options.agent.current
    uploadPrimary.lastChild.textContent = count ? '开始提取记忆（' + count + ' 项）' : '开始提取记忆'
  }
  paste.oninput = refreshUploadState
  const dropzone = importDropzone(files => {
    for (const file of files) {
      if (!queued.some(item => item.name === file.name && item.size === file.size && item.lastModified === file.lastModified))
        queued.push(file)
    }
    refreshUploadState()
  })
  refreshUploadState()

  const uploadPane = h('div', { class: 'import-pane stack' },
    dropzone, fileChips,
    h('div', { class: 'import-paste-box stack' },
      h('label', { class: 'import-sublabel', text: '粘贴文本（可选）' }), paste),
    h('div', { class: 'import-footer' },
      h('div', { class: 'import-footer-meta' }, finderBtn,
        h('span', { class: 'muted', text: options.agent.current ? '脱敏后由 ' + options.agent.current + ' 提取，审阅确认后入库' : '请先配置可用的后台执行 CLI' })),
      actions(uploadPrimary)))

  const dirInput = h('input', { class: 'import-dir-input', value: preset?.directory || options.imports.default_directory || '', placeholder: '输入本地目录的绝对路径，例如 /Users/…/docs' })
  const scanDirBtn = button('扫描并提取', () => actionsApi.directory(target(), dirInput.value.trim(), true), 'primary', 'sparkle')
  const draftDirBtn = button('仅创建草稿', () => actionsApi.directory(target(), dirInput.value.trim(), false), 'ghost')
  const refreshDirState = () => {
    const empty = !dirInput.value.trim()
    scanDirBtn.disabled = empty || !options.agent.current
    draftDirBtn.disabled = empty
  }
  dirInput.oninput = refreshDirState
  refreshDirState()

  const quickDirs = []
  const seenDirs = new Set()
  if (options.imports.default_directory) {
    seenDirs.add(options.imports.default_directory)
    quickDirs.push({ label: '默认目录 · ' + shortPath(options.imports.default_directory), path: options.imports.default_directory, accent: true })
  }
  for (const project of options.projects || []) {
    for (const binding of project.bindings || []) {
      if (binding.path && !seenDirs.has(binding.path) && quickDirs.length < 7) {
        seenDirs.add(binding.path)
        quickDirs.push({ label: project.name + ' · ' + shortPath(binding.path), path: binding.path, accent: false })
      }
    }
  }
  const quickRow = h('div', { class: 'import-quick-dirs' },
    quickDirs.map(item => button(item.label, () => { dirInput.value = item.path; refreshDirState() },
      'import-quick-chip' + (item.accent ? ' accent' : ''), 'folder', { title: item.path })),
    button(options.imports.default_directory ? '修改默认目录' : '设置默认目录', () => go('settings'), 'ghost import-quick-settings', 'settings'))

  const directoryPane = h('div', { class: 'import-pane stack' },
    field('目录路径', dirInput),
    quickRow,
    h('p', { class: 'import-dir-hint', text: '允许根目录：' + options.allowRoots.map(shortPath).join('、') }),
    h('div', { class: 'import-footer' },
      h('span', { class: 'muted', text: '自动跳过隐藏目录、二进制文件与敏感密钥' }),
      actions(draftDirBtn, scanDirBtn)))

  const tabUpload = button('上传或粘贴', () => setMode('upload'), 'import-tab', 'upload')
  const tabDir = button('扫描本地目录', () => setMode('directory'), 'import-tab', 'folder')
  function setMode(next) {
    mode = next
    state.importMode = next
    tabUpload.setAttribute('aria-pressed', String(mode === 'upload'))
    tabDir.setAttribute('aria-pressed', String(mode === 'directory'))
    uploadPane.hidden = mode !== 'upload'
    directoryPane.hidden = mode !== 'directory'
  }
  setMode(mode)

  return h('section', { class: 'panel import-workbench' },
    targetBar,
    h('div', { class: 'panel-body stack' },
      h('div', { class: 'import-mode-bar' },
        h('div', { class: 'import-mode-tabs', role: 'tablist' }, tabUpload, tabDir)),
      uploadPane, directoryPane))
}
function importCoverage(coverage) {
  const reasons = { ghostmem_state_dir: 'GhostMem 状态目录', excluded: '已过滤', symlink: '符号链接', unsupported: '格式不支持', too_large: '超出大小限制', unreadable: '无法读取', binary: '二进制', duplicate: '重复', empty: '空文档' }
  const summary = '覆盖报告 · 已处理 ' + (coverage.processed?.length || 0) + ' · 已跳过 ' + (coverage.skipped?.length || 0)
    + ((coverage.unprocessed?.length || 0) ? ' · 未处理 ' + coverage.unprocessed.length : '')
  return h('details', { class: 'import-report' }, h('summary', { text: summary }),
    coverage.interrupted && notice('第 ' + coverage.interrupted + ' 批调用中断，可点击重新扫描继续。', 'warn'),
    [['processed', '已处理'], ['skipped', '已跳过'], ['unprocessed', '未处理']].map(([key, label]) => {
      const files = coverage[key] || []
      if (!files.length) return null
      return h('div', {}, h('strong', { text: label + '（' + files.length + '）' }),
        files.map(file => h('p', { text: file.path + ' · ' + (reasons[file.reason] || file.chunks + ' 块') })))
    }))
}
function importDrafts(row, options, submit) {
  const categories = options.categories.map(({ id, title }) => [id, title])
  const filter = select([['', '全部分类'], ...categories], '', { 'aria-label': '筛选分类' })
  const search = h('input', { type: 'search', placeholder: '筛选标题或正文', 'aria-label': '筛选草稿' })
  const list = h('div', { class: 'stack' })
  const selected = new Set()
  const selectAll = h('input', { type: 'checkbox', 'aria-label': '全选当前筛选草稿' })
  const apply = button('确认入库', () => {
    const proposals = row.proposals.filter(item => selected.has(item.id)).map(item => ({ id: item.id, expectedVersion: item.version }))
    confirm('确认入库', '将选中的 ' + proposals.length + ' 条草稿写入核心记忆并同步投影。', '确认入库',
      () => submit('apply', { expectedSessionVersion: row.version, proposals }), { danger: false })
  }, 'primary', 'check', { disabled: true })
  const pendingRows = () => {
    const query = search.value.trim().toLowerCase()
    return row.proposals.filter(item => row.status === 'review' && item.status === 'pending' &&
      (!filter.value || item.category === filter.value) &&
      (item.title + ' ' + item.content).toLowerCase().includes(query))
  }
  const update = () => {
    const visiblePending = pendingRows()
    selectAll.disabled = !visiblePending.length
    selectAll.checked = Boolean(visiblePending.length) && visiblePending.every(item => selected.has(item.id))
    apply.disabled = !selected.size
    apply.lastChild.textContent = '确认入库' + (selected.size ? '（' + selected.size + '）' : '')
  }
  selectAll.onchange = () => {
    for (const item of pendingRows()) {
      if (selectAll.checked) selected.add(item.id)
      else selected.delete(item.id)
    }
    show(true)
  }
  function edit(item) {
    const title = h('input', { value: item.title, required: true, maxlength: 200 })
    const category = select(categories, item.category)
    const topic = h('input', { value: item.topic, maxlength: 64 })
    const summary = h('textarea', { value: item.summary, maxlength: 2000 })
    const content = h('textarea', { value: item.content, required: true, maxlength: 50000, rows: 7 })
    const tags = h('input', { value: item.tags.join(', '), placeholder: '用逗号分隔' })
    const locality = select(localityLabels, item.locality, { disabled: row.target_scope_type !== 'project' })
    const fields = h('div', { class: 'stack' }, field('标题', title), h('div', { class: 'field-grid' }, field('分类', category),
      field('领域专题', topic)), field('摘要', summary), field('正文', content), field('标签', tags), field('存储方式', locality))
    modalForm('编辑草稿', fields, '保存草稿', () => submit('proposals/' + item.id, {
      expectedSessionVersion: row.version, expectedVersion: item.version, title: title.value, category: category.value,
      topic: topic.value.trim() || null, summary: summary.value, content: content.value, locality: locality.value,
      tags: tags.value.split(/[,，]/).map(tag => tag.trim()).filter(Boolean),
    }, 'PATCH'))
  }
  function show(keepSelection = false) {
    if (!keepSelection) selected.clear()
    update()
    const query = search.value.trim().toLowerCase()
    const items = row.proposals.filter(item => (!filter.value || item.category === filter.value) &&
      (item.title + ' ' + item.content).toLowerCase().includes(query))
    list.replaceChildren(...items.map(item => {
      const pending = row.status === 'review' && item.status === 'pending'
      const checked = selected.has(item.id)
      const card = h('article', { class: 'import-draft stack' + (checked ? ' selected' : '') })
      const check = h('input', { type: 'checkbox', checked, 'aria-label': '选择 ' + item.title, onchange: () => {
        if (check.checked) selected.add(item.id)
        else selected.delete(item.id)
        card.classList.toggle('selected', check.checked)
        update()
      } })
      card.append(
        h('div', { class: 'import-draft-head' },
          h('div', { class: 'import-draft-title' }, pending && check, h('strong', { text: item.title })),
          actions(badge(labelFor(categories, item.category)), item.topic && badge(item.topic), localityBadge(item.locality),
            pending ? button('编辑', () => edit(item), 'ghost', 'edit') : badge(item.status === 'applied' ? '已入库' : '未入库', item.status === 'applied' ? 'ok' : ''))),
        item.summary && h('p', { class: 'import-draft-summary', text: item.summary }),
        prose(item.content),
        item.tags.length && h('p', { class: 'import-draft-tags', text: item.tags.map(tag => '#' + tag).join('  ') }),
        item.similarity.length && notice('相似记忆：' + item.similarity.map(match => match.title + '（' + Math.round(match.score * 100) + '%）').join('、'), 'warn'))
      return card
    }))
    if (!items.length) list.append(empty('review', '没有匹配的草稿'))
  }
  filter.onchange = () => show()
  search.oninput = () => show()
  show()
  return panel(panelHead('草稿审阅', row.proposals.length + ' 条草稿', row.status === 'review' && apply),
    h('div', { class: 'panel-body stack' },
      h('div', { class: 'import-draft-toolbar' },
        row.status === 'review' && h('label', { class: 'check-row' }, selectAll, h('span', { text: '全选' })),
        filter, search),
      list))
}
function importStepper(status) {
  const step = status === 'draft' ? 0 : ['queued', 'scanning'].includes(status) ? 1 : 2
  const steps = ['准备资料', '提取扫描', '审阅入库']
  return h('ol', { class: 'import-stepper', 'aria-label': '导入进度' }, steps.map((label, idx) =>
    h('li', { class: idx < step ? 'done' : idx === step ? 'current' : '' },
      h('span', { class: 'step-num', text: String(idx + 1) }), h('span', { text: label }))))
}
function sessionTitle(row) {
  if (row.source_kind === 'staging') return '受管临时目录'
  const parts = String(row.source_root || '').replace(/[/\\]+$/, '').split(/[/\\]/)
  return parts[parts.length - 1] || shortPath(row.source_root)
}
function importRail(sessions, activeId) {
  const head = panelHead('导入记录', sessions.length ? sessions.length + ' 条' : '',
    activeId && button('新建', () => go('imports'), 'ghost', 'plus'))
  const body = sessions.length
    ? h('div', { class: 'import-session-list' }, sessions.slice(0, 12).map(item =>
      h('button', { type: 'button', class: 'import-session-item' + (item.id === activeId ? ' active' : ''), onclick: () => go('imports', item.id) },
        h('div', { class: 'import-session-top' },
          h('span', { class: 'import-dot ' + (importStatusTone[item.status] || '') }),
          h('strong', { class: 'ellipsis', text: sessionTitle(item), title: item.source_root }),
          badge(importStatuses[item.status] || item.status, importStatusTone[item.status] || '')),
        h('div', { class: 'import-session-meta' },
          h('span', { class: 'ellipsis', text: shortPath(item.source_root), title: item.source_root }),
          h('time', { text: fmt(item.created_at) })))))
    : h('div', { class: 'import-rail-empty' }, h('p', { class: 'muted', text: '暂无导入记录' }))
  return h('aside', { class: 'panel import-rail' }, head, body)
}
async function importsPage(route) {
  const base = '/api/import/sessions'
  const path = base + '/' + encodeURIComponent(route.id)
  let [options, history, initial] = await Promise.all([api('/api/import/options'), api(base), route.id && api(path)])
  const message = h('div', { role: 'status' })
  const content = h('div', { class: 'section-stack import-main' })
  const engineSlot = h('div', { class: 'import-engine-bar' })
  const warnSlot = h('div')
  function renderEngine(agent) {
    const pill = h('div', { class: 'import-engine-pill' + (agent.current ? ' ready' : ' missing'), title: agentTooltip(agent) },
      h('span', { class: 'import-dot ' + (agent.current ? 'ok' : 'warn') }),
      h('span', { class: 'import-engine-name', text: '执行引擎：' + agentLabel(agent) }))
    const refreshBtn = iconButton('重新检测执行引擎', 'refresh', async () => {
      refreshBtn.disabled = true
      try {
        const refreshed = await api('/api/import/options?refresh=1')
        toast(refreshed.agent.current ? '已检测执行引擎：' + refreshed.agent.current : '未检测到可用的执行引擎')
        refresh(route)
      } catch (err) { toast(responseError(err)) } finally { refreshBtn.disabled = false }
    })
    engineSlot.replaceChildren(pill, refreshBtn, button('设置', () => go('settings'), 'ghost', 'settings'))
    warnSlot.replaceChildren(...(agent.current ? [] : [notice('未检测到通过安全预检的执行 CLI，请安装 pi / claude / codex / opencode / gemini 后点击右上角重新检测。', 'warn')]))
  }
  renderEngine(options.agent)
  const header = pageHead('批量导入', '上传文档、粘贴笔记或扫描本地目录，审阅草稿后确认入库。', [engineSlot])
  const rail = importRail(history.sessions, route.id)
  let busy = false
  const error = err => message.replaceChildren(...errorWithReload(err, reloadOnConflict(route)).filter(Boolean))
  async function perform(action) {
    if (busy) return
    busy = true
    message.replaceChildren()
    try { await action() } catch (err) { error(err) } finally { busy = false }
  }
  if (!initial) {
    const workbench = importSource(options, {
      quickUpload: (target, files, text) => perform(async () => {
        const created = await write('/api/import/staging', 'POST', { target, expectedConfigHash: options.configHash })
        const sessionPath = base + '/' + encodeURIComponent(created.id)
        const postNew = (action, body = {}) => write(sessionPath + '/' + action, 'POST', body)
        if (files.length) await uploadDocuments(files, options, postNew)
        if (text.trim()) await postNew('text', { text })
        const fresh = await api(sessionPath)
        await postNew('scan', { expectedVersion: fresh.version })
        toast('已开始提取记忆')
        go('imports', created.id)
      }),
      openFinderStaging: target => perform(async () => {
        const created = await write('/api/import/staging', 'POST', { target, expectedConfigHash: options.configHash })
        await write(base + '/' + encodeURIComponent(created.id) + '/open-folder', 'POST', {})
        toast('已创建并打开临时文件夹')
        go('imports', created.id)
      }),
      directory: (target, directory, autoScan) => perform(async () => {
        if (!directory) throw Error('请输入目录路径。')
        const created = await write(base, 'POST', { target, expectedConfigHash: options.configHash, sourceKind: 'directory', directory })
        if (autoScan) {
          await write(base + '/' + encodeURIComponent(created.id) + '/scan', 'POST', { expectedVersion: created.version })
          toast('已开始扫描目录')
        }
        go('imports', created.id)
      }),
    })
    return resultPage([header, warnSlot, message, h('div', { class: 'import-shell' }, workbench, rail)])
  }
  const post = (action, body = {}, method = 'POST') => write(path + '/' + action, method, body)
  let row = initial
  const running = () => ['queued', 'scanning'].includes(row.status)
  const submit = async (action, body, method) => {
    const result = await post(action, body, method)
    if (action === 'apply') {
      writeToast(result, '已入库 ' + result.memoryIds.length + ' 条记忆')
      if (result.projectionError) message.replaceChildren(notice(result.projectionError, 'error'))
    }
    render(result.session || result)
  }
  function staging() {
    const text = h('textarea', { placeholder: '粘贴 Markdown 或纯文本', rows: 4 })
    const drop = importDropzone(files => perform(async () => {
      await uploadDocuments(files, options, post)
      render(await api(path))
      toast('已上传 ' + files.length + ' 个文件')
    }))
    return h('div', { class: 'import-staging-grid' },
      h('div', { class: 'stack' }, drop,
        row.files.length ? h('div', { class: 'import-file-list' }, row.files.map(item => h('span', { class: 'import-file-chip' },
          icon('file'), h('span', { class: 'ellipsis', text: item.original, title: item.original }),
          h('small', { text: formatBytes(item.size) })))) : null),
      h('div', { class: 'stack' }, field('补充粘贴文本', text), actions(button('保存文本', () => perform(async () => {
        const result = await post('text', { text: text.value })
        text.value = ''
        render(await api(path))
        toast('已保存 ' + result.name)
      })))))
  }
  function render(next) {
    row = next
    const active = running()
    const managed = row.source_kind === 'staging' && !row.cleaned_at && row.status !== 'expired'
    const progress = row.progress
    const label = scopeName({ scope_type: row.target_scope_type, scope_id: row.target_scope_id }, directory(options))
    const pct = progress.total ? Math.min(100, Math.round((progress.processed / progress.total) * 100)) : 0
    const controls = actions(
      managed && button('打开文件夹', () => perform(() => post('open-folder')), '', 'folder'),
      active ? button(row.run.cancel_requested ? '正在取消' : '取消扫描', () => perform(() => submit('cancel')), 'danger', null, { disabled: !!row.run.cancel_requested })
        : !row.cleaned_at && row.status !== 'expired' && button(row.status === 'draft' ? '开始扫描' : '重新扫描',
          () => perform(() => submit('scan', { expectedVersion: row.version })), 'primary', 'sparkle', { disabled: !options.agent.current }),
      managed && !active && button('清理', () => confirm('清理临时目录', '永久删除此临时目录中的全部文件。', '确认清理',
        async () => { await post('cleanup'); render(await api(path)) }), 'ghost danger', 'trash'))
    const progressBox = (active || progress.total !== undefined) && h('div', { class: 'import-progress' },
      active && (progress.total
        ? h('progress', { class: 'import-progress-bar', max: '100', value: String(pct) })
        : h('div', { class: 'import-progress-track' }, h('div', { class: 'import-progress-fill pulse' }))),
      h('div', { class: 'import-metrics' },
        h('span', { text: '引擎：' + (row.run.provider || options.agent.current || '—') }),
        progress.total !== undefined && h('span', { text: '进度：' + progress.processed + ' / ' + progress.total + ' 块' }),
        progress.calls !== undefined && h('span', { text: '调用：' + progress.calls + ' 次' }),
        progress.proposals !== undefined && h('span', { text: '草稿：' + progress.proposals + ' 条' })))
    content.replaceChildren(
      h('section', { class: 'panel import-session-card' },
        h('div', { class: 'import-session-header' },
          h('div', { class: 'import-session-nav' }, button('新建导入', () => go('imports'), 'ghost', 'back'), importStepper(row.status)),
          controls),
        h('div', { class: 'panel-body stack' },
          h('div', { class: 'import-meta-strip' },
            badge(importStatuses[row.status] || row.status, importStatusTone[row.status] || ''),
            badge(label + ' · ' + labelFor(localityLabels, row.target_locality)),
            row.cleaned_at && badge('已清理'),
            h('code', { class: 'path import-path-copy', title: '点击复制：' + row.source_root, text: shortPath(row.source_root), onclick: () => copy(row.source_root) })),
          managed && !active && staging(),
          row.run.error_message && notice(row.run.error_message, 'error'),
          progressBox,
          progress.total !== undefined && importCoverage(row.coverage))),
      ...(!active && row.proposals.length ? [importDrafts(row, options, submit)] : []))
    schedule()
  }
  let timer, polling = false
  function schedule() {
    clearTimeout(timer)
    if (state.route !== route || document.hidden || !running() || polling) return
    timer = setTimeout(async () => {
      if (state.route !== route || document.hidden || !running()) return
      polling = true
      try {
        const next = await api(path)
        if (state.route === route && running() && next.run_id === row.run_id && next.version >= row.version) render(next)
      } catch (err) { error(err) } finally { polling = false; schedule() }
    }, 1000)
  }
  return resultPage([header, warnSlot, message, h('div', { class: 'import-shell' }, content, rail)], undefined, () => {
    state.importVisibility = schedule
    render(initial)
  })
}
document.addEventListener('visibilitychange', () => {
  state.importVisibility?.()
  state.maintenanceVisibility?.()
})

const maintenanceActions = { merge: '合并', update: '更新', archive: '归档', conflict: '冲突' }
const maintenanceFields = { category: '分类', topic: '专题', tags: '标签', title: '标题', summary: '摘要', content: '正文' }
const maintenanceStates = { queued: '排队中', running: '整理中', awaiting_review: '待裁决', succeeded: '已完成', failed: '失败', canceled: '已取消' }
const maintenanceBase = '/api/maintenance'

function maintenanceValue(key, value, dirs) {
  if (key === 'category') return dirs.categories.find(entry => entry.id === value)?.title || value
  if (key === 'tags') return value?.join('、') || '—'
  return value || '—'
}

function maintenanceDiff(item, dirs) {
  const row = item.targets[0]
  const changes = Object.entries(maintenanceFields).filter(([key]) => key in item.payload.fields &&
    JSON.stringify(row[key]) !== JSON.stringify(item.payload.fields[key]))
  return h('div', { class: 'maintenance-diff' }, changes.map(([key, label]) => h('div', { class: 'maintenance-change' },
    h('strong', { text: label }), ['原值', '建议'].map((caption, index) => h('div', {},
      h('small', { text: caption }), prose(maintenanceValue(key, index ? item.payload.fields[key] : row[key], dirs)))))))
}

function maintenanceEditor(item, dirs, send, reload, draft) {
  const { targets, refs, payload, displayAction } = item
  const merging = displayAction !== 'update'
  const taxonomy = item.kind === 'taxonomy'
  const conflict = displayAction === 'conflict'
  const keep = select([['', '请选择保留项'], ...targets.map((row, i) => [row.id, refs[i] + ' · ' + row.title])],
    draft?.keep_id || payload.keep_id || '', { required: true })
  const category = select(dirs.categories.map(({ id, title }) => [id, title]), '')
  const topic = h('input', { maxlength: 64, disabled: targets[0].tier === 'episodic' })
  const tags = h('input', { placeholder: '用逗号分隔' })
  const title = h('input', { required: true, maxlength: 200 })
  const summary = h('textarea', { maxlength: 2000, rows: 3 })
  const content = h('textarea', { required: true, maxlength: 50000, rows: 8 })
  const outcome = h('p', { class: 'muted' })
  const controls = { category, topic, tags, title, summary, content }
  const original = {}
  function loadFields() {
    const index = merging ? targets.findIndex(row => row.id === keep.value) : 0
    const row = targets[index] || targets[0]
    const values = { ...row, ...(draft ? draft.fields : payload.fields) }
    if (topic.disabled) values.topic = null
    if (conflict && !draft) values.content = targets.map(target => target.content).join('\n\n')
    if (item.redacted && !draft && (merging || 'content' in payload.fields)) values.content = ''
    for (const [key, control] of Object.entries(controls)) {
      control.value = key === 'tags' ? values.tags.join(', ') : values[key] ?? ''
      original[key] = control.value
    }
    if (merging) outcome.textContent = index < 0 ? '选择保留项后，核对合并结果。' :
      '保留 ' + refs[index] + '，软归档 ' + refs.filter((_, i) => i !== index).join('、') + '，保留历史版本。'
  }
  keep.onchange = loadFields
  loadFields()
  const metadata = h('div', { class: 'field-grid' }, field('分类', category), field('领域专题', topic))
  const fields = h('div', { class: 'stack maintenance-edit' }, advisoryWarnings(draft?.warnings),
    merging && field('保留项', keep), merging && outcome,
    !taxonomy && field('标题', title), metadata, field('标签', tags), !taxonomy && field('摘要', summary),
    !taxonomy && !item.truncated && field('正文', content),
    item.redacted && !taxonomy && notice('含脱敏内容，请核对原文。替换正文时须手动填写完整内容。'))
  const label = merging ? '合并' : taxonomy ? '分类调整' : '更新'
  const modal = modalForm('编辑' + label, fields, '确认' + label, () => {
    const values = { title: title.value.trim(), category: category.value, topic: topic.value.trim() || null,
      summary: summary.value, content: content.value, tags: tags.value.split(/[,，]/).map(tag => tag.trim()).filter(Boolean) }
    const proposed = (draft ? draft.fields : payload.fields) || {}
    const changes = Object.fromEntries(Object.entries(values).filter(([key]) =>
      key in proposed || controls[key].value !== original[key] || (merging && key === 'content')).map(([key, value]) =>
      [key, draft && controls[key].value === original[key] && key in proposed ? proposed[key] : value]))
    return send(merging ? { action: 'merge', keep_id: keep.value, fields: changes } :
      { action: taxonomy ? 'apply' : 'revise', fields: changes })
  }, { reload })
  modal.dialog.classList.add('maintenance-editor')
}

const advisoryVerdicts = { supported: '符合代码', contradicted: '与代码冲突', partial: '部分符合', obsolete: '已过时', insufficient_evidence: '证据不足' }
const advisoryActions = { keep: '保留', merge: '合并', update: '更新', archive: '归档', ignore: '忽略', uncertain: '待确认' }
const advisorySelections = new Map()

function advisoryReport(report) {
  const verdict = report.verdict
  const confidence = { high: '高', medium: '中', low: '低' }[report.confidence]
  return h('section', { class: 'advisory-report' },
    h('div', { class: 'badge-row' }, badge(advisoryVerdicts[verdict], verdict === 'supported' ? 'ok' : 'warn'),
      badge('置信度 ' + confidence), badge('建议' + advisoryActions[report.recommended_action], 'accent'),
      report.redacted && badge('已脱敏', 'warn')),
    prose(report.summary),
    report.limitations?.map(text => h('p', { class: 'muted', text: '核查限制 · ' + text })),
    report.findings.map(({ path, lines, verification, note, snippet }) => {
      const location = path + (lines ? ':' + lines.start + '-' + lines.end : '')
      return h('section', { class: 'advisory-finding' },
        h('div', { class: 'badge-row' }, h('code', { text: location }),
          verification === 'verified' ? badge('已核验', 'ok') : badge('仅路径')),
        prose(note), snippet && h('details', {}, h('summary', { text: '代码片段' }),
          h('pre', {}, h('code', { text: snippet }))))
    }))
}

function advisoryWarnings(warnings) {
  if (!warnings?.length) return null
  return h('details', { class: 'advisory-warnings' },
    h('summary', { text: '核查限制与提示（' + warnings.length + ' 条）' }),
    h('ul', {}, warnings.map(text => h('li', { text }))))
}

function reviewAdvisory(item, dirs, send, reload, draft) {
  const { action, keep_id, warnings, advisoryRef } = draft
  const submit = choice => send({ ...choice, advisoryRef })
  if (['merge', 'apply', 'revise'].includes(action)) return maintenanceEditor(item, dirs, submit, reload, draft)
  const label = advisoryActions[action]
  const message = h('div', { class: 'stack' }, advisoryWarnings(warnings),
    h('p', { text: action === 'ignore' ? '忽略此提案，保留原记忆。' : '软归档以下标记的记忆，保留历史版本。' }),
    item.targets.map((row, index) => {
      const effect = action === 'ignore' ? '保持原样' : row.id === keep_id ? '保留' : '软归档'
      return h('div', {}, badge(effect, effect === '软归档' ? 'warn' : 'ok'), ' ', item.refs[index], ' · ', row.title)
    }))
  confirm('审阅建议 · ' + label, message, '确认' + label, () => submit({ action, ...(keep_id && { keep_id }) }), { reload })
}

function advisoryPanel(item, dirs, send, reload, panels) {
  const base = maintenanceBase + '/proposals/' + item.id + '/advisory'
  const panel = h('section', { class: 'advisory-panel', hidden: true })
  const entry = button('AI 调研代码库', toggle, item.kind === 'conflict' ? 'advisory-highlight' : '', 'code', { 'aria-expanded': 'false' })
  const message = h('div', { role: 'status' })
  const content = h('div', { class: 'advisory-content' })
  const question = h('textarea', { rows: 2, maxlength: 2000, placeholder: '可选：指定你想重点核实的代码或问题…' })
  const follow = h('textarea', { rows: 2, maxlength: 2000, placeholder: '继续追问…', 'aria-label': '继续追问' })
  const elapsed = h('span')
  const phase = h('span')
  panel.append(message, content)
  let options, status, bindingId, timer, startedAt, selectedTurn, busy = false, revision = 0
  const live = () => panel.isConnected && !panel.hidden
  const active = () => ['queued', 'running'].includes(status?.job?.status)
  const shared = { close, schedule, refresh: load, binding: () => bindingId }
  panels.add(shared)

  function close() {
    clearTimeout(timer)
    revision++
    panel.hidden = true
    entry.setAttribute('aria-expanded', 'false')
    busy = false
  }
  function toggle() {
    if (!panel.hidden) return close()
    entry.setAttribute('aria-expanded', 'true')
    panel.hidden = false
    load()
  }
  function sync() {
    panels.forEach(other => {
      if (other !== shared && other.binding() === bindingId) other.refresh()
    })
  }
  function schedule() {
    clearTimeout(timer)
    if (live() && !document.hidden && !busy && (active() || status?.busy))
      timer = setTimeout(() => load(true), active() ? 1500 : 2500)
  }
  function errorMessage(error) {
    if (error.status === 409) return '共享会话正忙或调研已失效，请稍后重试或重新调研。'
    if (error.status === 404) return '提案或作业已失效，请重新调研。'
    if (error.status === 403) return '此目录已不可用，请检查绑定和访问范围。'
    if (error.status === 429) return '调研队列已满，请稍后重试。'
    if (error.status === 503) return '当前没有可用的只读 Agent，请检查后台配置。'
    return '调研请求失败，请稍后重试。'
  }
  async function load(poll = false, warning = '') {
    if (!live() || busy || (poll && document.hidden)) return
    const token = ++revision
    busy = true
    clearTimeout(timer)
    const wasActive = active()
    try {
      if (!poll) {
        if (!options) message.replaceChildren(notice('正在检查可用目录和 Agent…'))
        const next = await api(base + '/options')
        if (token !== revision) return
        options = next
        const saved = advisorySelections.get(item.id)
        const selected = options.bindings.find(b => b.bindingId === saved) || (!options.requiresSelection && options.bindings[0])
        bindingId = selected?.bindingId
        status = undefined
      }
      if (bindingId) {
        const next = await api(query(base, { bindingId, jobId: poll && active() && status.job.jobId }))
        if (token !== revision) return
        status = next
        const selected = options.bindings.find(b => b.bindingId === bindingId)
        selected.session.turns = status.turns
      }
      message.replaceChildren(...(warning ? [notice(warning, 'warn')] : []))
      if (!poll || !active()) render()
      if (wasActive && !active() && poll) sync()
      if (active()) updateProgress()
    } catch (error) {
      if (token !== revision) return
      message.replaceChildren(notice(errorMessage(error), 'warn'))
      if ([403, 404].includes(error.status)) {
        status = undefined
        content.replaceChildren()
      }
    } finally {
      if (token === revision) { busy = false; schedule() }
    }
  }
  async function post(action, data) {
    if (busy || !live()) return
    busy = true
    clearTimeout(timer)
    const token = revision
    try {
      const result = await write(base + '/' + action, 'POST', data)
      if (token !== revision) return
      message.replaceChildren()
      if (action === 'prefill') return reviewAdvisory(item, dirs, send, reload, result)
      if (action === 'reset' || action === 'cancel') {
        selectedTurn = undefined
        busy = false
        await load()
      } else {
        startedAt = Date.now()
        selectedTurn = undefined
        question.value = follow.value = ''
        status = { ...status, job: result, busy: true }
        render()
      }
      sync()
    } catch (error) {
      if (token !== revision) return
      const warning = errorMessage(error)
      if (error.status === 409) {
        busy = false
        await load(false, action === 'prefill' ? '代码或提案已变化，建议重新调研' : warning)
      } else message.replaceChildren(notice(warning, 'warn'))
    } finally {
      if (token === revision) { busy = false; schedule() }
    }
  }
  function updateProgress() {
    startedAt ??= Date.now()
    phase.textContent = status.job.status === 'queued' ? '排队中' : '调研中'
    elapsed.textContent = '已耗时 ' + Math.floor((Date.now() - startedAt) / 1000) + ' 秒'
  }
  function start(followUp) {
    const text = (followUp ? follow : question).value.trim()
    if (followUp && !text) return follow.focus()
    advisorySelections.set(item.id, bindingId)
    return post(followUp ? 'follow-up' : 'start', { bindingId, requestId: crypto.randomUUID?.() || crypto.getRandomValues(new Uint32Array(4)).join('-'),
      expectedVersion: item.version, expectedConfigHash: options.configHash, ...(text && { question: text }),
      ...(followUp && { sessionGeneration: status.sessionGeneration, expectedTurn: status.turns }) })
  }
  function render() {
    const { bindings, available, unavailableReason, scopeNotice } = options
    const directory = bindings.find(b => b.bindingId === bindingId)
    const picker = bindings.length > 1 || options.requiresSelection ? field('调研目录', select([['', '请选择调研目录'], ...bindings.map(b => [b.bindingId,
      [b.projectName, shortPath(b.path), b.session.turns && '已复用 ' + b.session.turns + ' 轮'].filter(Boolean).join(' · ')])], bindingId || '',
    { disabled: active(), onchange: event => {
      advisorySelections.set(item.id, event.target.value)
      selectedTurn = undefined
      load()
    } })) : directory && h('div', { class: 'advisory-directory' }, directory.projectName, ' · ', pathLabel(directory.path))
    const scope = scopeNotice && notice(item.targets[0].scope_type === 'global' ? '全局记忆仅核查所选代码库。' : scopeNotice)
    const disabled = !available || !status || status.busy || status.turns >= status.maxTurns
    const reason = !available ? (unavailableReason === 'no_binding' ? '请先绑定本机项目目录，并检查允许访问的范围。' :
      '请安装并配置 pi、claude 或 opencode。Codex / Gemini 暂不支持代码库只读调研。') :
      status?.busy && !active() ? '同目录的其他提案正在调研，请稍后再试。' :
        status?.turns >= status?.maxTurns ? '已达到共享会话轮次上限，请重置会话。' : ''
    const engine = [options.provider, options.model || '默认模型'].join(' · ')
    const startButton = button('开始调研', () => start(false), 'primary', null, { disabled })
    const nodes = [picker, scope, reason && notice(reason, 'warn')]
    if (active()) {
      updateProgress()
      nodes.push(h('div', { class: 'advisory-progress' }, h('div', { class: 'maintenance-meta' }, phase, engine, elapsed),
      h('progress', { 'aria-label': '调研进度' }), button('取消调研', () => post('cancel', {
        jobId: status.job.jobId, sessionGeneration: status.sessionGeneration,
      }), 'danger')))
    } else {
      startedAt = undefined
      const outcome = { failed: '调研失败，请检查 Agent 配置或重试。', canceled: '调研已取消。', interrupted: '调研已中断，请重置会话。', stale: '代码或提案已变化，建议重新调研' }
      if (outcome[status?.job?.status]) nodes.push(notice(outcome[status.job.status], 'warn'))
      if (status?.stale) nodes.push(notice('代码或提案已变化，建议重新调研', 'warn'))
      if (status?.latest) {
        const current = status.history.find(turn => turn.turn === selectedTurn) || status.latest
        if (status.history.length > 1) nodes.push(field('调研记录', select(status.history.map(turn => [String(turn.turn),
          '第 ' + turn.turn + ' 轮' + (turn.turn === status.latest.turn ? ' · 最新' : '')]), String(current.turn),
        { onchange: event => { selectedTurn = Number(event.target.value); render() } })))
        nodes.push(advisoryReport(current.report))
        if (current.turn === status.latest.turn && status.canPrefill) nodes.push(actions(button('按建议预填并审阅', () => post('prefill', {
          expectedVersion: item.version, bindingId, sessionGeneration: status.sessionGeneration, expectedTurn: status.latest.turn,
        }), 'primary')))
      }
      if (status?.canFollowUp) nodes.push(h('div', { class: 'advisory-input' }, follow, button('继续追问', () => start(true))))
      else nodes.push(h('div', { class: 'advisory-input' }, question, startButton))
    }
    if (status && options.provider) nodes.push(h('div', { class: 'advisory-session' },
      h('span', { text: engine + ' · 共享会话第 ' + status.turns + '/' + status.maxTurns + ' 轮（同次整理、同目录提案共享上下文）' }),
      button('重置会话', () => confirm('重置共享会话？', '将清空当前共享会话下所有提案的调研记录和上下文。', '确认重置',
        () => post('reset', { bindingId, sessionGeneration: status.sessionGeneration, expectedTurn: status.turns })),
      'ghost', null, { disabled: !status.canReset || !status.turns })))
    content.replaceChildren(...nodes.filter(Boolean))
  }
  return { entry, panel }
}

function maintenanceCard(item, dirs, submit, reload, panels) {
  const { targets, refs, payload, displayAction: action } = item
  const first = targets[0]
  const send = choice => submit('proposals/' + item.id + '/resolve', { expectedVersion: item.version, ...choice })
  const edit = () => maintenanceEditor(item, dirs, send, reload)
  const approve = (label, message, choice) => button(label, () => confirm(label, message, '确认' + label, () => send(choice), { reload }),
    '', null, { disabled: item.truncated })
  const options = []
  const idLine = action === 'merge' ? refs.join(' + ') + ' → ' + item.keepRef : refs.join(' ↔ ')
  const heading = h('div', { class: 'maintenance-heading' },
    h('div', { class: 'maintenance-title' }, badge(maintenanceActions[action], { merge: 'accent', update: 'ok', archive: '', conflict: 'warn' }[action]),
      h('strong', { class: 'maintenance-refs', text: idLine }), targets.length === 1 && h('strong', { text: first.title })),
    button('忽略', event => runAction(event, () => send({ action: 'ignore' })), 'ghost'))
  const labels = h('div', { class: 'badge-row' }, badge(item.source === 'local' ? '本地精确重复' : 'Agent 建议'),
    badge(labelFor([...scopeTypeLabels, templateScope], first.scope_type) + ' · ' + scopeName(first, dirs)),
    localityBadge(first.locality), badge(labelFor(tierLabels, first.tier)), item.competing && badge('目标重叠', 'warn'),
    item.truncated && badge('正文截断', 'warn'), item.redacted && badge('已脱敏', 'warn'))
  const sides = targets.map((row, i) => h('section', { class: 'maintenance-side' },
    h('strong', {}, h('span', { class: 'maintenance-refs', text: refs[i] }), ' · ', row.title),
    row.summary && h('p', { class: 'muted', text: row.summary }),
    action === 'conflict' ? prose(row.content) : h('details', { open: action === 'archive' },
      h('summary', { text: '原文' }), prose(row.content)),
    item.evidence?.filter(entry => entry.ref === refs[i]).map(entry => h('blockquote', {},
      badge(entry.matched ? '证据匹配' : '证据未匹配', entry.matched ? 'ok' : 'warn'), prose(entry.quote)))))
  let comparison
  if (action === 'merge') {
    comparison = h('div', { class: 'maintenance-merge' }, h('div', { class: 'maintenance-originals' }, sides),
      h('section', { class: 'maintenance-side maintenance-suggestion' }, h('strong', { text: '建议合并结果 · ' + item.keepRef }),
        Object.entries(payload.fields).map(([key, value]) => h('div', {}, h('small', { text: maintenanceFields[key] }),
          prose(maintenanceValue(key, value, dirs))))))
    options.push(button('编辑并确认合并', edit, 'primary'))
    if (!item.redacted && !item.truncated && !payload.fields.content.includes('[REDACTED]')) {
      options.push(button('确认合并', () => confirm('确认合并', '保留 ' + item.keepRef + '，软归档 ' +
        refs.filter(ref => ref !== item.keepRef).join('、') + '，保留历史版本。', '确认合并',
      () => send({ action: 'merge', keep_id: payload.keep_id, fields: payload.fields }), { reload })))
    }
  } else if (action === 'update') {
    comparison = maintenanceDiff(item, dirs)
    if (item.kind === 'taxonomy') options.push(button('批准分类', event => runAction(event, () => send({ action: 'apply' })), 'primary'))
    options.push(button(item.kind === 'taxonomy' ? '编辑并确认' : '编辑并确认更新', edit, item.kind === 'taxonomy' ? '' : 'primary'))
  } else if (action === 'archive') {
    comparison = sides[0]
    options.push(button('确认归档', () => confirm('确认归档 ' + refs[0], '将软归档「' + first.title + '」，保留历史版本。',
      '确认归档', () => send({ action: 'archive' }), { reload }), 'danger'))
  } else {
    comparison = h('div', { class: 'maintenance-pair' }, sides)
    targets.forEach((row, i) => options.push(approve('保留 ' + refs[i], '保留 ' + refs[i] + '，软归档 ' + refs[1 - i] + '，保留历史版本。',
      { action: 'keep', keep_id: row.id })))
    options.push(button('合并编辑', edit, '', null, { disabled: item.truncated }))
  }
  const advisory = advisoryPanel(item, dirs, send, reload, panels)
  return h('article', { class: 'panel maintenance-record', 'data-action': action }, heading, labels,
    h('p', { class: 'maintenance-reason', text: item.rationale }), comparison, actions(options, advisory.entry), advisory.panel)
}

function maintenanceReport(run) {
  const data = run.coverage
  return [maintenanceStates[run.status], [run.provider, run.model].filter(Boolean).join(' / '),
    data.total !== undefined && '覆盖 ' + data.processed + '/' + data.total + ' 条记忆',
    data.groupSummaries && '分组 ' + data.groupSummaries.length + ' 组',
    data.calls !== undefined && '调用 ' + data.calls + ' 次', data.proposals !== undefined && '提案 ' + data.proposals + ' 条',
    data.interrupted && '第 ' + data.interrupted + ' 次调用中断', data.partial && '部分完成', run.error_message].filter(Boolean).join(' · ')
}

function maintenanceWorkbench(run, items, dirs, submit, reload, focusProject, panels) {
  const list = h('div', { class: 'maintenance-list' })
  const counts = Object.fromEntries(Object.keys(maintenanceActions).map(action => [action, items.filter(item => item.displayAction === action).length]))
  const safe = items.filter(item => item.safeBatchEligible)
  const versions = rows => rows.map(({ id, version }) => ({ id, expectedVersion: version }))
  const batch = button('安全批量批准（' + safe.length + ' 条）', () => confirm('安全批量批准',
    h('div', { class: 'stack' }, '确认以下分类调整并同步投影。', safe.map(item => h('section', {},
      h('strong', { text: item.refs[0] + ' · ' + item.targets[0].title }), maintenanceDiff(item, dirs)))), '确认批量批准',
    () => submit('proposals/batch-safe', { proposals: versions(safe) }), { danger: false, reload }), '', null, { disabled: !safe.length })
  const count = run.pendingCount
  const canIgnore = !focusProject || (Array.isArray(run.scopes) && run.scopes.length === 1 &&
    run.scopes[0].scope_type === 'project' && run.scopes[0].scope_id === focusProject.id)
  const label = items.length ? '全部忽略（' + count + ' 条）' : '全部忽略（清理本轮）'
  const ignore = button(label, () => confirm('忽略本次全部 ' + count + ' 条待处理建议？',
    '将忽略本次全部 ' + count + ' 条待处理建议。原记忆、历史版本和 .memory/ 不会发生变化，已确认的操作不会撤销。', '确认全部忽略',
    () => submit('runs/' + run.id + '/ignore-all', { expectedRunVersion: run.version, expectedPendingCount: count,
      expectedPendingDigest: run.pendingDigest }), { reload }), 'danger')
  const groups = run.coverage.groupSummaries || []
  const oversized = groups.filter(group => group.status === 'scope_too_large').length
  const summary = h('section', { class: 'panel maintenance-summary' },
    h('div', { class: 'maintenance-meta' }, dateLabel(run.created_at), ' · ', maintenanceReport(run),
      oversized > 0 && badge(oversized + ' 组超限，已跳过语义探查', 'warn')),
    h('div', { class: 'maintenance-summary-text', text: run.coverage.summary || items[0]?.runSummary }),
    run.stalePendingCount > 0 && notice('有 ' + run.stalePendingCount + ' 条建议因目标变动或不可见已失效'),
    groups.length > 1 && h('details', {}, h('summary', { text: '分组摘要' }), groups.map(group =>
      h('p', { text: group.total + ' 条记忆 · ' + group.summary }))),
    h('div', { class: 'maintenance-totals' }, h('div', { class: 'maintenance-counts' },
      Object.entries(maintenanceActions).map(([key, label]) => h('span', {}, label, ' ', h('strong', { text: counts[key] })))),
    actions(items.length > 0 && batch, canIgnore ? ignore : h('span', { class: 'muted', text: '切换全部范围后可整轮忽略' }))))
  if (!items.length) return [summary]
  const tabs = [['', '全部'], ...Object.entries(maintenanceActions)].map(([key, label]) =>
    button(label + ' ' + (key ? counts[key] : items.length), () => filter(key), '', null, { 'aria-pressed': 'false', 'data-action': key }))
  function filter(key) {
    state.maintenanceAction = key
    tabs.forEach(tab => tab.setAttribute('aria-pressed', String(tab.dataset.action === key)))
    panels.forEach(panel => panel.close())
    panels.clear()
    const visible = items.filter(item => !key || item.displayAction === key)
    list.replaceChildren(...(visible.length ? visible.map(item => maintenanceCard(item, dirs, submit, reload, panels)) :
      [h('p', { class: 'muted', text: '此类型暂无待裁决提案' })]))
  }
  filter(counts[state.maintenanceAction] ? state.maintenanceAction : '')
  return [summary, h('div', { class: 'maintenance-tools', role: 'group', 'aria-label': '按操作类型筛选' }, tabs), list]
}

async function maintenancePage(route) {
  const base = maintenanceBase
  const [status, dirs, history, reviews] = await Promise.all([api(base + '/status'), loadDirectory(), api(base + '/runs'), api(base + '/proposals')])
  const focus = dirs.byProject.get(state.maintenanceProjectId)
  const inProject = row => row?.scope_type === 'project' && row.scope_id === focus.id
  const runs = history.runs.filter(run => {
    if (!focus) return true
    if (!Array.isArray(run.scopes) || !run.scopes.some(inProject)) return false
    const groups = run.coverage.groupSummaries || []
    return !groups.length || ['queued', 'running'].includes(run.status) || groups.some(group => inProject(group.scope)) ||
      reviews.proposals.some(item => item.run_id === run.id && item.targets.every(inProject))
  }).map(run => {
    const groups = run.coverage.groupSummaries || []
    if (!focus || !groups.length || groups.every(group => !group.scope || inProject(group.scope))) return run
    const selected = groups.filter(group => inProject(group.scope))
    const total = selected.reduce((sum, group) => sum + group.total, 0)
    const processed = selected.filter(group => ['completed', 'local_only'].includes(group.status))
      .reduce((sum, group) => sum + group.total, 0)
    return { ...run, coverage: { total, processed, groupSummaries: selected, partial: total !== processed,
      summary: selected.map(group => group.summary).join('\n') } }
  })
  const items = reviews.proposals.filter(item => !focus || item.targets.every(inProject))
  const waiting = runs.filter(run => run.status === 'awaiting_review' && run.pendingCount > 0 &&
    (!focus || run.stalePendingCount > 0 || items.some(item => item.run_id === run.id)))
  const current = waiting.find(run => run.id === state.maintenanceRunId) || waiting[0]
  if (current?.id !== state.maintenanceRunId) state.maintenanceAction = ''
  state.maintenanceRunId = current?.id
  const reload = () => refresh(route)
  const plan = status.maintenance
  const enabled = switchInput(plan.enabled, '启用定时整理')
  const period = select([['24', '每天'], ['168', '每周'], ['custom', '自定义小时']], [24, 168].includes(plan.interval_hours) ? String(plan.interval_hours) : 'custom')
  const hours = h('input', { type: 'number', min: 1, max: 720, required: true, value: plan.interval_hours })
  const custom = field('间隔小时数', hours)
  const scope = select([['all', '全部'], ['selected', '指定项目和分组']], plan.scope_mode)
  const checks = []
  const selection = h('div', { class: 'maintenance-choices' }, ['project', 'group'].map(type =>
    h('div', {}, h('strong', { text: type === 'project' ? '项目' : '分组' }), scopeOwnerOptions(dirs, type).map(([id, name]) => {
      const input = h('input', { type: 'checkbox', checked: plan[type + '_ids'].includes(id) })
      checks.push({ type, id, input })
      return h('label', { class: 'check-row' }, input, h('span', { text: name }))
    }))))
  function updatePlan() {
    custom.hidden = period.value !== 'custom'
    selection.hidden = scope.value !== 'selected'
  }
  period.onchange = scope.onchange = updatePlan
  updatePlan()
  const selected = type => checks.filter(item => item.type === type && item.input.checked && !selection.hidden).map(item => item.id)
  const save = event => runAction(event, () => write('/api/config', 'PATCH', { expectedConfigHash: status.configHash,
    maintenance: { enabled: enabled.checked, interval_hours: Number(custom.hidden ? period.value : hours.value),
      scope_mode: scope.value, project_ids: selected('project'), group_ids: selected('group') } }), result => {
    writeToast(result, '计划已保存')
    refresh(route)
  })
  const submit = async (path, body) => {
    const result = await write(base + '/' + path, 'POST', body)
    const label = result.reused ? '已有整理任务运行中（当前为' + (result.inspectRepository ? '只读查阅项目代码' : '仅快照整理') + '）'
      : result.ignoredCount ? '已忽略 ' + result.ignoredCount + ' 条建议' : '已提交'
    writeToast(result, label)
    reload()
  }
  const inspectRepository = h('input', { type: 'checkbox', checked: status.active?.inspectRepository ?? true, disabled: !!status.active })
  const lookup = h('label', { class: 'panel maintenance-focus-info' }, inspectRepository,
    '手动整理时按需只读查阅项目源码。仅限唯一授权目录，相关片段可能发送给所选模型。')
  const start = (label, projectId) => button(label, event => runAction(event,
    () => submit('run', { expectedConfigHash: status.configHash, projectId, inspectRepository: inspectRepository.checked })),
    'primary', 'refresh', { disabled: !!status.active })
  const header = pageHead('记忆整理', '导出脱敏快照供后台 Agent 自由探查，按操作清单人工确认后才生效。', [start('立即整理', focus?.id)])
  header.classList.add('maintenance-header')
  const banner = focus && h('section', { class: 'panel maintenance-focus' },
    h('div', { class: 'maintenance-focus-info' }, badge('项目整理', 'accent'), h('strong', { text: focus.name })),
    actions(button('返回项目', () => go('projects', focus.id), 'ghost', 'back'),
      button('切换全部范围', () => { state.maintenanceProjectId = ''; reload() }, 'ghost'), start('立即整理此项目', focus.id)))
  const policyLabel = plan.enabled ? ['已开启', plan.interval_hours === 24 ? '每天' : plan.interval_hours === 168 ? '每周' :
    '每 ' + plan.interval_hours + ' 小时', plan.scope_mode === 'all' ? '全部' : '指定项目和分组', '下次时间 ' + fmt(status.next_due_at)].join(' · ') : '未开启'
  const policy = h('details', { class: 'panel maintenance-policy', open: !current },
    h('summary', { text: '定时策略：' + policyLabel }), h('div', { class: 'panel-body stack' },
      h('div', { class: 'maintenance-plan' }, h('label', { class: 'switch-row' }, '启用定时整理', enabled), field('周期', period), custom, field('范围', scope)),
      selection, actions(button('保存计划', save))))
  let active = status.active, timer, busy = false
  const progress = h('section', { class: 'panel maintenance-progress', role: 'status', hidden: !active || (focus && !active.scopes.some(inProject)) })
  function showProgress() {
    const { total, processed } = active.coverage
    progress.replaceChildren(h('div', { class: 'maintenance-heading' }, h('span', { text: maintenanceReport(active) }),
      button('取消整理', event => runAction(event, () => submit('runs/' + active.id + '/cancel', {})), 'danger', null, { disabled: !!active.cancel_requested })),
      h('progress', { class: 'import-progress-bar', 'aria-label': '整理进度', max: total || 1, value: total ? processed : undefined }))
  }
  if (active) showProgress()
  function poll() {
    clearTimeout(timer)
    if (state.route !== route || document.hidden || !active || busy) return
    timer = setTimeout(async () => {
      if (state.route !== route || document.hidden) return
      busy = true
      try {
        active = await api(base + '/runs/' + active.id)
        if (['queued', 'running'].includes(active.status)) showProgress()
        else { active = null; refresh(route) }
      } catch (error) { toast(responseError(error)) } finally { busy = false; poll() }
    }, 1000)
  }
  const switcher = waiting.length > 1 && field('待裁决运行', select(waiting.map(run => [run.id,
    [fmt(run.created_at), run.provider, (focus ? items.filter(item => item.run_id === run.id).length : run.pendingCount) + ' 条待审',
      run.stalePendingCount ? run.stalePendingCount + ' 条失效' : ''].filter(Boolean).join(' · ')]), current.id,
    { onchange: event => { state.maintenanceRunId = event.target.value; state.maintenanceAction = ''; reload() } }))
  const panels = new Set()
  const workbench = current ? maintenanceWorkbench(current, items.filter(item => item.run_id === current.id), dirs, submit, reload, focus, panels) :
    h('p', { class: 'muted', text: '暂无待裁决提案' })
  const records = h('details', { class: 'panel maintenance-history' }, h('summary', { text: '运行历史记录' }), runs.map(run =>
    h('div', { class: 'maintenance-history-row' }, h('div', { class: 'maintenance-meta' }, dateLabel(run.created_at),
      badge(run.trigger === 'scheduled' ? '定时' : '手动'), h('span', { text: maintenanceReport(run) })),
    run.coverage.summary && h('p', { text: run.coverage.summary.slice(0, 180) }))))
  return resultPage([header, h('div', { class: 'maintenance-page' }, banner, lookup, progress, policy, switcher, workbench, records)], focus?.name, () => {
    state.closeAdvisories = () => {
      panels.forEach(panel => panel.close())
      clearTimeout(timer)
      state.closeAdvisories = state.maintenanceVisibility = undefined
    }
    state.maintenanceVisibility = () => {
      poll()
      panels.forEach(panel => panel.schedule())
    }
    poll()
  })
}


async function settingsPage(route) {  const [settings, session, options] = await Promise.all([api('/api/config'), api('/api/session'), api('/api/import/options')])
  const cfg = settings.config
  const provider = select([['auto', '自动'], ...options.agent.providers.map(item => [item.provider, item.provider + (item.available ? '（可用）' : '（不可用）')])], cfg.background_agent.provider)
  const model = h('input', { class: 'inline-input', value: cfg.background_agent.model, maxlength: 200, placeholder: '使用 CLI 默认模型' })
  const timeout = h('input', { type: 'number', min: 30, max: 3600, required: true, value: cfg.background_agent.timeout_seconds })
  const defaultDirectory = h('input', { class: 'inline-input', value: cfg.imports.default_directory, placeholder: '绝对路径' })
  const globalRead = switchInput(cfg.scopes.allow_global_read, '允许读取全局记忆')
  const coreApproval = select([
    ['agent', 'AI 自主决定（推荐，不确定时自动进待审核）'],
    ['all', '仅用户明确确认时免审核'],
    ['preferences', '仅用户明确偏好免审核'],
    ['none', '全部需人工审核'],
  ], cfg.scopes.core_approval, { 'aria-label': 'MCP 核心记忆审核策略' })
  const instructionLanguage = select([
    ['en', 'English（默认）'],
    ['zh', '中文'],
  ], cfg.integration.instruction_language || 'en', { 'aria-label': 'Agent 指令语言' })
  const autoRegister = switchInput(cfg.integration.auto_register, '新 Git 仓库自动接入')
  const autoRegisterMode = select([
    ['full', '完整模式（自动零侵入生成 .memory/）'],
    ['mcp-only', '仅 MCP 模式（不向仓库写入文件）'],
  ], cfg.integration.auto_register_mode, { class: 'auto-register-mode', 'aria-label': '自动接入默认模式', disabled: !autoRegister.checked })
  autoRegister.addEventListener('change', () => { autoRegisterMode.disabled = !autoRegister.checked })
  const hooks = switchInput(cfg.hooks.enabled, 'Hooks 总开关')
  const extraction = switchInput(cfg.extraction.enabled, '自动提取')
  const uiAuth = switchInput(cfg.ui?.auth !== false, 'Web 管理台权限校验')
  const projectionFields = [
    ['index_max_lines', '索引最大行数', 40, 500, '行', 200],
    ['index_max_bytes', '索引最大字节数', 2048, 32768, 'B', 12288],
    ['inline_doc_max_entries', '单文档内联条数上限', 0, 20, '条', 6],
    ['inline_doc_max_bytes', '单文档内联字节上限', 0, 8192, 'B', 3072],
  ]
  const projection = {}
  const projectionRows = projectionFields.map(([key, title, min, max, unit, initial]) => {
    const input = h('input', { type: 'number', min, max, step: 1, required: true, value: cfg.projection[key], 'aria-label': title })
    projection[key] = input
    const hint = unit === 'B' ? `（默认 ${initial / 1024} KiB，1 KiB = 1024 B）` : ''
    return settingsRow(title, `${min}–${max} ${unit}，默认 ${initial} ${unit}${hint}`, input, 'label')
  })
  const retention = h('input', { type: 'number', min: 1, step: 1, required: true, value: cfg.daemon.retention_days, 'aria-label': '日志保留天数' })
  const label = h('input', { value: session.machine.label || '', required: true, class: 'inline-input', 'aria-label': '本机名称' })
  const messages = h('div', { class: 'stack', hidden: true })
  const showError = (error) => {
    if (!messages.isConnected) return
    messages.replaceChildren(...errorWithReload(error, () => refresh(route)).filter(Boolean))
    messages.hidden = false
    messages.scrollIntoView({ block: 'nearest' })
  }
  let configHash = settings.configHash
  let machineHash = session.machine.hash
  async function saveConfig(event) {
    event.preventDefault()
    const form = event.currentTarget
    const submit = form.querySelector('[type="submit"]')
    if (submit.disabled) return
    submit.disabled = true
    messages.hidden = true
    try {
      if (!Number.isInteger(retention.valueAsNumber) || retention.valueAsNumber < 1) throw Error('日志保留天数须为正整数。')
      const result = await write('/api/config', 'PATCH', { scopes: { allow_global_read: globalRead.checked, core_approval: coreApproval.value },
        integration: { instruction_language: instructionLanguage.value, auto_register: autoRegister.checked, auto_register_mode: autoRegisterMode.value },
        background_agent: { provider: provider.value, model: model.value.trim(), timeout_seconds: timeout.valueAsNumber },
        imports: { default_directory: defaultDirectory.value.trim() },
        projection: Object.fromEntries(Object.entries(projection).map(([key, input]) => [key, input.valueAsNumber])),
        hooks: { enabled: hooks.checked }, extraction: { enabled: extraction.checked }, ui: { auth: uiAuth.checked }, daemon: { retention_days: retention.valueAsNumber }, expectedConfigHash: configHash })
      configHash = result.configHash
      writeToast(result, '设置已保存')
    } catch (error) { showError(error) } finally { submit.disabled = false }
  }
  async function saveMachine(event) {
    event.preventDefault()
    const submit = event.currentTarget.querySelector('[type="submit"]')
    if (submit.disabled) return
    submit.disabled = true
    messages.hidden = true
    try {
      if (!label.value.trim()) throw Error('请输入本机名称。')
      const result = await write('/api/machine', 'PATCH', { label: label.value.trim(), expectedMachineHash: machineHash })
      machineHash = result.machine.hash
      label.value = result.machine.label
      updateMachine(result.machine)
      writeToast(result, '本机名称已保存')
    } catch (error) { showError(error) } finally { submit.disabled = false }
  }
  async function download() {
    const response = await api('/api/export?scope=workspace', { raw: true })
    const filename = response.headers.get('Content-Disposition')?.match(/filename="([a-z0-9.-]+)"/i)?.[1]
    if (!filename) throw Error('缺少导出文件名。')
    const url = URL.createObjectURL(await response.blob())
    const link = h('a', { href: url, download: filename })
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  const policies = panel(h('form', { class: 'settings-form', onsubmit: saveConfig }, panelHead('记忆与处理策略'),
    settingsRow('后台执行 Agent', agentLabel(options.agent), provider, 'label'),
    h('div', { class: 'settings-row' }, agentChecks(options.agent)),
    settingsRow('模型', '留空时使用 CLI 默认模型。', model, 'label'),
    settingsRow('单次调用超时', '30–3600 秒', timeout, 'label'),
    settingsRow('默认导入目录', '批量导入时可直接选择此目录。', defaultDirectory, 'label'),
    settingsRow('允许读取全局记忆', '允许 Agent 读取全局作用域的记忆。', globalRead, 'label'),
    settingsRow('MCP 核心记忆审核策略', '控制调用 MCP 的 AI 写入核心记忆时是否直接生效（后台自动提取始终进入待审核）。', coreApproval, 'label'),
    settingsRow('Agent 指令语言', '控制写入全局或项目 AGENTS.md 及 MCP 引导的语言版本（保存后同步更新已接入客户端）。', instructionLanguage, 'label'),
    settingsRow('新 Git 仓库自动接入', 'Agent 在未注册的 Git 仓库调用 MCP 时自动识别并接入（开箱即用，跳过已手动解绑的目录）。', autoRegister, 'label'),
    settingsRow('自动接入默认模式', '', autoRegisterMode, 'label'),
    settingsRow('Hooks 总开关', '控制各 Agent 的启动记忆注入，以及 Claude Code、Gemini CLI 和 Codex CLI 的会话捕获。', hooks, 'label'),
    settingsRow('自动提取', '从会话中识别和提取候选记忆。', extraction, 'label'),
    settingsRow('Web 管理台权限校验', '默认开启一次性令牌与会话校验；关闭后可直接访问与刷新（重启 ghostmem ui 后生效）。', uiAuth, 'label'),
    ...projectionRows,
    h('p', { class: 'field-help', text: '任一内联上限设为 0 关闭混合内联，不影响小项目全紧凑模式。' }),
    settingsRow('日志保留天数', '设置历史日志的保留周期。', retention, 'label'),
    h('div', { class: 'settings-foot' }, h('button', { type: 'submit', class: 'primary', text: '保存设置' }))))
  const machineId = session.machine.machine_id
  const identity = panel(h('form', { class: 'settings-form', onsubmit: saveMachine }, panelHead('本机身份'),
    settingsRow('本机名称', '用于区分不同机器上的记忆。', actions(label, h('button', { type: 'submit', text: '保存名称' }))),
    settingsRow('机器 ID', '', actions(h('code', { class: 'machine-id', text: machineId }), iconButton('复制机器 ID', 'copy', () => copy(machineId))))))
  const exports = panel(panelHead('导出与导入'),
    settingsRow('工作区', session.workspace?.name, actions(
      button('导出全工作区便携包', (event) => runAction(event, download, () => toast('已生成导出文件'), showError), '', 'download'),
      button('导入便携包', () => workspaceImport(configHash, route), 'primary'),
      button('完整备份', (event) => runAction(event, () => write('/api/actions/backup', 'POST', {}),
        (result) => infoModal('备份已创建', [['备份目录', pathLabel(result.dir)], ['清单文件', pathLabel(result.manifest)]]), showError), '', 'backup'))))
  return resultPage([pageHead('系统设置', '管理记忆策略、本机身份和数据导入导出。'), h('div', { class: 'section-stack settings-stack' }, messages, policies, identity, exports)],
    undefined, () => updateMachine(session.machine))
}

const pages = { overview: overviewPage, memories: memoriesPage, 'search-test': searchTestPage, sessions: sessionsPage, review: reviewPage,
  groups: groupPage, projects: projectsPage, templates: templatesPage, agents: agentsPage, imports: importsPage, maintenance: maintenancePage, settings: settingsPage }
$('brand-mark').append(icon('ghost'))
$('menu-toggle').append(icon('menu'))
$('menu-toggle').addEventListener('click', () => setMenu($('menu-toggle').getAttribute('aria-expanded') !== 'true'))
function themeIcon() {
  const dark = document.documentElement.dataset.theme === 'dark'
  const label = dark ? '切换至浅色主题' : '切换至深色主题'
  const toggle = $('theme-toggle')
  toggle.setAttribute('aria-label', label)
  toggle.title = label
  toggle.replaceChildren(icon(dark ? 'sun' : 'moon'))
}
$('theme-toggle').addEventListener('click', () => {
  const root = document.documentElement
  root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark'
  themeIcon()
})
$('logout').append(icon('logout'))
$('logout').addEventListener('click', async () => {
  try { await write('/api/auth/logout', 'POST', {}) } catch { /* Credentials are cleared locally either way. */ }
  showReauth()
})
const onHistoryChange = () => {
  if (!state.creds) return
  const next = parseRouteHash(location.hash)
  if (next.view === state.route.view && next.id === state.route.id && next.tab === state.route.tab) return
  go(next.view, next.id, next.tab, { fromHash: true })
}
window.addEventListener('hashchange', onHistoryChange)
window.addEventListener('popstate', onHistoryChange)
themeIcon()
bootstrap()
