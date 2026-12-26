const { app, BrowserWindow, Menu, Tray, dialog, nativeImage, shell, screen } = require('electron')
const { mkdirSync } = require('node:fs')
const { dirname, join } = require('node:path')
const { startWorkspace, workspaceOrigin } = require('./workspace.cjs')
const { protectWindow } = require('./navigation.cjs')

const title = 'YY-Research'
const profile = join(process.env.LOCALAPPDATA || app.getPath('appData'), title, 'Desktop')
const root = app.isPackaged ? join(dirname(process.execPath), 'app') : dirname(__dirname)
const node = app.isPackaged ? join(root, 'runtime/node.exe') : process.env.npm_node_execpath
const logo = app.isPackaged ? join(__dirname, 'yy-logo.png') : join(root, 'frontend/src/assets/yy-logo.png')
const origin = workspaceOrigin()
let win, tray, workspace
let owned = false
let connecting = false
let confirming = false
let quitting = false
let notified = false

function show() {
  if (!win || win.isDestroyed() || quitting) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function hide() {
  if (!tray || tray.isDestroyed()) return win.minimize()
  win.hide()
  if (!notified && process.platform === 'win32') {
    notified = true
    tray.displayBalloon({
      title, content: 'YY 仍在后台运行。点击托盘图标恢复窗口，右键选择「退出 YY」可完全退出。',
      noSound: true, iconType: 'none',
    })
  }
}

async function quit() {
  if (confirming || quitting) return
  if (owned) {
    confirming = true
    show()
    const result = await dialog.showMessageBox(win, {
      type: 'question', title, message: '退出 YY 并停止本次启动的后台？',
      detail: '网页端也会断开，正在执行的任务可能中断。要保留任务，请选择「收起到托盘」。',
      buttons: ['退出 YY', '收起到托盘', '取消'], defaultId: 1, cancelId: 2, noLink: true,
    })
    confirming = false
    if (result.response === 1) return hide()
    if (result.response !== 0) return
  }
  quitting = true
  win?.hide()
  tray?.setToolTip(title + ' 正在退出')
  const code = await workspace?.stop()
  if (owned && code !== 0) dialog.showErrorBox(title, '未能确认所有后台均已停止，请检查本机服务状态。')
  app.exit()
}

function installMenus() {
  const menu = [
    { label: '显示工作台', click: show },
    { label: '收起到托盘', click: hide },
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
  if (quitting || connecting) return
  connecting = true
  win.setProgressBar(2)
  // A reload can take over if the browser launcher we previously shared has exited.
  if (reload && !owned) workspace = undefined
  try {
    while (!quitting) {
      try {
        if (!workspace) {
          if (!node) throw Error('START_FAILED')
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
        show()
        return
      } catch (error) {
        if (quitting) return
        if (!owned) {
          const failed = workspace
          workspace = undefined
          await failed?.stop()
        }
        if (quitting) return
        const detail = {
          EADDRINUSE: '端口 ' + new URL(origin).port + ' 已被占用，未能确认是 YY。请检查占用程序后重试。',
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
    hide()
  })
  win.webContents.on('render-process-gone', () => void recover())
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F5' && !input.isAutoRepeat) {
      event.preventDefault()
      void connect(true)
    }
  })
  win.once('ready-to-show', show)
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
    void quit()
  })
  app.whenReady().then(openDesktop).catch(() => {
    dialog.showErrorBox(title, '桌面窗口初始化失败，请检查安装文件和本机数据目录。')
    app.exit(1)
  })
}
