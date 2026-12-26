const { app, BrowserWindow, Menu, Tray, dialog, nativeImage, shell, screen } = require('electron')
const { mkdirSync } = require('node:fs')
const { dirname, join } = require('node:path')
const { startWorkspace, workspaceOrigin } = require('./workspace.cjs')
const { protectWindow } = require('./navigation.cjs')
const { closePreferences, exitLabel, closePrompt } = require('./close-action.cjs')

const title = 'YY-Research'
const profile = join(process.env.LOCALAPPDATA || app.getPath('appData'), title, 'Desktop')
const root = app.isPackaged ? join(dirname(process.execPath), 'app') : dirname(__dirname)
const node = app.isPackaged ? join(root, 'runtime/node.exe') : process.env.npm_node_execpath
const logo = app.isPackaged ? join(__dirname, 'yy-logo.png') : join(root, 'frontend/src/assets/yy-logo.png')
const origin = workspaceOrigin()
let win, tray, workspace, preferences
let owned
let connecting = false
let confirming = false
let quitting = false
let notified = false
let inTray = false

function show() {
  if (!win || win.isDestroyed() || quitting) return
  inTray = false
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function hide() {
  if (!tray || tray.isDestroyed()) return win.minimize()
  inTray = true
  win.hide()
  if (!notified && process.platform === 'win32') {
    notified = true
    tray.displayBalloon({
      title, content: '点击托盘图标恢复窗口。右键可更改关闭方式或退出 YY。',
      noSound: true, iconType: 'none',
    })
  }
}

function connected() {
  return !!workspace && owned !== undefined
}

function setCloseAction(action) {
  if (!connected()) return
  try {
    preferences.set(action)
  } catch {
    dialog.showErrorBox(title, '关闭方式未能保存。请检查桌面数据目录是否可写。')
  }
  installMenus()
}

async function requestClose(explicit = false) {
  if (confirming || quitting) return
  confirming = true
  const handle = workspace
  const ready = connected()
  try {
    // Ctrl+Q and the tray's Quit command must work even with "always hide".
    let action = ready ? (explicit ? 'ask' : preferences.get()) : 'exit'
    let status
    if (ready && action === 'exit') {
      status = await handle.closeStatus()
      if (handle !== workspace || !connected()) return
      if (status !== 'OK') action = 'ask'
    }
    if (action === 'ask') {
      show()
      const result = await dialog.showMessageBox(win, closePrompt(ready, explicit, status))
      if (handle !== workspace || !connected()) return
      if (result.response !== 0 && result.response !== 1) return
      action = result.response === 0 ? 'exit' : 'tray'
      if (!explicit && result.checkboxChecked) setCloseAction(action)
    }
    if (action === 'tray') return hide()
    quitting = true
  } catch {
    dialog.showErrorBox(title, '未能确认关闭方式，已保留工作台和后台。')
    return
  } finally {
    confirming = false
  }
  win?.hide()
  tray?.setToolTip(title + ' 正在退出')
  const code = await handle?.stop().catch(() => 1)
  if (ready && code !== 0) dialog.showErrorBox(title, '未能确认所有后台均已停止，请检查本机服务状态。')
  app.exit()
}

function installMenus() {
  const ready = connected()
  const menu = [
    { label: '显示工作台', click: show },
    { label: '收起到托盘', click: hide },
    { label: '关闭窗口时', enabled: ready, submenu: [
      ['ask', '每次询问'], ['tray', '收起到托盘'], ['exit', exitLabel(ready)],
    ].map(([action, label]) => ({
      label, type: 'radio', checked: preferences.get() === action,
      click: () => setCloseAction(action),
    })) },
    { type: 'separator' },
    { label: '在浏览器中打开', enabled: !!workspace, click: () => shell.openExternal(origin + '/') },
    { label: '重新加载', accelerator: 'Ctrl+R', click: () => connect(true) },
    { type: 'separator' },
    { label: '退出 YY', accelerator: 'Ctrl+Q', click: () => app.quit() },
  ]
  tray.setContextMenu(Menu.buildFromTemplate(menu))
  tray.setToolTip(workspace ? title + (owned ? ' · 本机后台运行中' : ' · 已连接现有工作台') : title)
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '工作台', submenu: menu },
    { label: '编辑', submenu: [
      { role: 'undo', label: '撤销' }, { role: 'redo', label: '重做' }, { type: 'separator' },
      { role: 'cut', label: '剪切' }, { role: 'copy', label: '复制' },
      { role: 'paste', label: '粘贴' }, { role: 'selectAll', label: '全选' },
    ] },
    { label: '视图', submenu: [
      { role: 'zoomIn', label: '放大' }, { role: 'zoomOut', label: '缩小' },
      { role: 'resetZoom', label: '实际大小' }, { role: 'togglefullscreen', label: '全屏', accelerator: 'F11' },
    ] },
  ]))
}

async function connect(reload = false) {
  if (quitting || confirming || connecting) return
  connecting = true
  win.setProgressBar(2)
  // A reload can take over if the browser launcher we previously shared has exited.
  if (reload && !owned) workspace = undefined
  try {
    while (!quitting) {
      try {
        if (!workspace) {
          if (!node) throw Error('START_FAILED')
          owned = undefined
          const handle = startWorkspace(root, node)
          workspace = handle
          owned = await handle.ready
          if (quitting) return
          if (owned) handle.closed.then(code => {
            if (quitting || workspace !== handle) return
            // A clean independent shutdown comes from the native uninstall wizard.
            if (code === 0) return app.exit()
            workspace = undefined
            owned = false
            installMenus()
            if (!connecting) void recover()
          })
          installMenus()
        }
        await win.loadURL(origin + '/')
        if (!inTray) show()
        return
      } catch (error) {
        if (quitting) return
        if (!owned) {
          const failed = workspace
          workspace = undefined
          // A failed navigation is not a request to stop an existing Web host.
          if (owned === undefined) await failed?.stop()
        }
        if (quitting) return
        const detail = {
          EADDRINUSE: '端口 ' + new URL(origin).port + ' 已被占用，未能确认当前用户的 YY 工作台。若是旧版 YY，请先保存工作并退出旧版，再重试。',
          ASSETS_MISSING: '找不到工作台页面。请完整解压桌面版，或使用 YY-Research-Desktop.cmd 重新构建。',
          TIMEOUT: '等待本机服务就绪超时，请稍后重试。',
        }[error.message] || '工作台未能启动。请检查桌面版文件是否齐全，然后重试。'
        if (!await retry(detail)) return
      }
    }
  } finally {
    connecting = false
    if (!win.isDestroyed()) win.setProgressBar(-1)
  }
}

async function retry(detail) {
  show()
  const { response } = await dialog.showMessageBox(win, {
    title, type: 'warning', message: '暂时无法打开 YY 工作台', detail,
    buttons: ['重试', '退出'], defaultId: 0, cancelId: 1,
  })
  if (response !== 0) app.quit()
  return response === 0
}

async function recover() {
  if (!quitting && !connecting && await retry('本机服务或页面已意外停止。重试将重新加载工作台。')) {
    await connect(true)
  }
}

function openDesktop() {
  preferences = closePreferences(profile)
  const image = nativeImage.createFromPath(logo)
  const { width, height } = image.getSize()
  const side = Math.min(width, height)
  const icon = image.crop({ x: (width - side) / 2, y: (height - side) / 2, width: side, height: side })
  const area = screen.getPrimaryDisplay().workAreaSize
  win = new BrowserWindow({
    title, icon, show: false, autoHideMenuBar: true, backgroundColor: '#fafafa',
    width: Math.min(area.width, 1520), height: Math.min(area.height, 960),
    minWidth: Math.min(area.width, 900), minHeight: Math.min(area.height, 600),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
  })
  protectWindow(win, origin, { shell, dialog })
  tray = new Tray(icon.resize({ width: 24, height: 24 }))
  tray.on('click', show)
  tray.on('balloon-click', show)
  installMenus()
  win.on('close', event => {
    if (quitting) return
    event.preventDefault()
    void requestClose()
  })
  win.webContents.on('render-process-gone', () => void recover())
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F5' && !input.isAutoRepeat) {
      event.preventDefault()
      void connect(true)
    }
  })
  win.once('ready-to-show', () => { if (!inTray) show() })
  return connect()
}

app.setName(title)
app.setAppUserModelId('YY-Research.Desktop')
mkdirSync(profile, { recursive: true })
app.setPath('userData', profile)
app.setPath('sessionData', profile)
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', show)
  app.on('activate', show)
  app.on('before-quit', event => {
    event.preventDefault()
    void requestClose(true)
  })
  app.whenReady().then(openDesktop).catch(() => {
    dialog.showErrorBox(title, '桌面窗口初始化失败，请检查安装文件和本机数据目录。')
    app.exit(1)
  })
}
