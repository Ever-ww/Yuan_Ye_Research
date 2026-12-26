const orca = 'http://127.0.0.1:6768'
const note = 'http://127.0.0.1:6772'

function parse(value) {
  if (!URL.canParse(value)) return
  const url = new URL(value)
  if (!url.username && !url.password && ['http:', 'https:'].includes(url.protocol)) return url
}

function policy(workspace) {
  const origins = new Set([workspace, orca, note])
  const local = value => origins.has(parse(value)?.origin)
  function mainPage(value) {
    const url = parse(value)
    return url?.origin === workspace && ['/', '/index.html'].includes(url.pathname)
  }

  // Pairing fragments belong to Orca's embedded web client, never to a shell command.
  function external(value) {
    const url = parse(value)
    if (!url || /(?:#|[?&])(?:pairing|deviceToken)=|orca(?::|%3a)(?:\/|%2f)/i.test(value)) return
    if (url.origin === orca) return url.href === orca + '/web-index.html' ? url.href : undefined
    if (url.origin === note || url.origin === workspace) return url.href === url.origin + '/' ? url.href : undefined
    if (url.protocol === 'https:') return url.href
  }

  function permission(origin, name, mediaTypes) {
    if (!local(origin)) return false
    if (['clipboard-sanitized-write', 'fullscreen', 'loopback-network', 'local-network-access'].includes(name)) return true
    if (name === 'clipboard-read') return '读取剪贴板'
    if (name === 'media' && parse(origin).origin === orca &&
        mediaTypes?.length === 1 && mediaTypes[0] === 'audio') return '使用麦克风'
    return false
  }
  return { mainPage, external, permission }
}

function protectWindow(win, workspace, { shell, dialog }) {
  const { mainPage, external, permission } = policy(workspace)
  const contents = win.webContents
  const open = value => {
    const href = external(value)
    if (href) void shell.openExternal(href).catch(() =>
      dialog.showErrorBox('YY-Research', '无法打开链接，请检查系统默认浏览器。'))
  }
  contents.setWindowOpenHandler(({ url }) => {
    open(url)
    return { action: 'deny' }
  })
  contents.on('will-navigate', event => {
    if (mainPage(event.url)) return
    event.preventDefault()
    open(event.url)
  })
  contents.on('will-redirect', event => {
    if (event.isMainFrame && !mainPage(event.url)) event.preventDefault()
  })
  contents.on('will-attach-webview', event => event.preventDefault())
  const ses = contents.session
  ses.setPermissionCheckHandler((sender, name, origin) =>
    sender === contents && mainPage(sender.getURL()) && permission(origin, name) === true)
  ses.setPermissionRequestHandler((sender, name, respond, details) => {
    const requester = details.requestingUrl
    const decision = sender === contents && mainPage(sender.getURL()) &&
      permission(requester, name, details.mediaTypes)
    if (typeof decision === 'boolean') return respond(decision)
    if (!win.isFocused()) return respond(false)
    void dialog.showMessageBox(win, {
      type: 'question', title: 'YY-Research', message: '允许本次' + decision + '吗？',
      detail: '请求来自 ' + new URL(requester).origin, buttons: ['允许一次', '取消'], defaultId: 1, cancelId: 1,
    }).then(({ response }) => respond(response === 0 && !win.isDestroyed()), () => respond(false))
  })
}

module.exports = { policy, protectWindow }
