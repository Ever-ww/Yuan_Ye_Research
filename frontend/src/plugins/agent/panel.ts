import icon from './icon.svg?url'
import './style.css'
import type { PluginLifecycle } from '../contract'
import { mountPairing } from './pairing'
import { downloadMeter } from './progress'
import { desktopTimeout, orcaWeb, returnToLocal, serviceChanged, submitAction, type Operation, type OrcaStatus } from './service'

const labels = {
  start: '启动 Orca 后台', download: '下载 Orca', install: '安装 Orca',
}
const startDetail = (desktop: boolean) => desktop
  ? '先启动本机后台，再打开桌面窗口。两个界面共用同一个 Orca，退出 YY 时会保留已打开的窗口。'
  : '默认不打开 Orca 窗口。关闭网页后服务继续运行，关闭 YY 启动窗口时服务会停止。'
type Action = keyof typeof labels
const desktopGraceMs = 12000
const progress = {
  'switch-and-pair': ['正在切换到 Orca 后台', '等待桌面端正常退出并启动本机后台。请在发起切换的页面完成配对。'],
  desktop: ['正在启动 Orca 后台并打开桌面端', '等待本机服务就绪，两个界面将共用同一个 Orca。'],
  start: ['正在启动 Orca 后台', '服务就绪后将自动打开 Orca，复用已保存的配对。'],
  stop: ['正在停止 Orca 后台', '停止后，你可以随时重新启动。'],
  restart: ['正在重启 Orca 后台', '本机服务就绪后，YY 将自动连接。'],
  download: ['正在下载 Orca', '安装包将保存到 Windows 的“下载”文件夹。'],
  install: ['正在安装 Orca', '请在 Orca 安装向导中完成安装。YY 会自动检测安装结果。'],
}

export function statusView() {
  const panel = document.createElement('div')
  panel.className = 'orca-panel'
  panel.innerHTML = `
    <div class="orca-status">
      <div class="orca-status-card" data-guide="agent-status">
        <div class="orca-status-header">
          <div class="orca-status-icon"><img alt="" /></div>
          <div role="status">
            <h2 class="orca-status-title">正在检测本机 Orca</h2>
            <p class="orca-status-detail">正在检查安装和运行状态。</p>
          </div>
        </div>
        <div class="orca-error" hidden>
          <span role="alert"></span>
          <a href="https://orca.dev/download" target="_blank" rel="noreferrer" hidden>前往官网下载</a>
        </div>
        <span class="orca-official-status" role="status" hidden>已请求打开 Orca 官网，请在新标签页中继续。若未打开，请检查浏览器的弹窗设置。</span>
        <label class="orca-start-desktop" hidden><input type="checkbox">同时打开 Orca 桌面端</label>
        <div class="orca-actions" hidden>
          <button type="button" class="orca-retry">重新检测</button>
          <button type="button" class="orca-primary" data-guide="agent-start" hidden></button>
        </div>
      </div>
    </div>`
  panel.querySelector('img')!.src = icon
  return panel
}

export function mount(container: HTMLElement, lifecycle?: PluginLifecycle): () => void {
  const panel = statusView()
  const status = panel.querySelector<HTMLElement>('.orca-status')!
  const title = panel.querySelector<HTMLElement>('.orca-status-title')!
  const detail = panel.querySelector<HTMLElement>('.orca-status-detail')!
  const errorBox = panel.querySelector<HTMLElement>('.orca-error')!
  const errorText = errorBox.querySelector('span')!
  const meter = downloadMeter()
  errorBox.before(meter.root)
  const official = errorBox.querySelector('a')!
  const officialStatus = panel.querySelector<HTMLElement>('.orca-official-status')!
  official.onclick = () => { officialStatus.hidden = false }
  const actions = panel.querySelector<HTMLElement>('.orca-actions')!
  const retry = panel.querySelector<HTMLButtonElement>('.orca-retry')!
  const primary = panel.querySelector<HTMLButtonElement>('.orca-primary')!
  const desktopOption = panel.querySelector<HTMLElement>('.orca-start-desktop')!
  const withDesktop = desktopOption.querySelector('input')!
  withDesktop.onchange = () => { detail.textContent = startDetail(withDesktop.checked) }
  let frame: HTMLIFrameElement | undefined
  const workspace = document.createElement('div')
  workspace.className = 'orca-workspace'
  workspace.dataset.guide = 'agent-online'
  workspace.hidden = true
  panel.append(workspace)
  let pollingPaused = false
  let disposed = false
  let switchFailure = ''
  let desktopWaitStarted: number | undefined
  const pairing = mountPairing(workspace, url => {
    if (workspace.hidden) throw new Error('Orca offline')
    // Only changing the current hash would not re-run Orca's startup logic.
    // Navigate a fresh blank frame without retaining the offer in a DOM attribute.
    const next = createFrame()
    workspace.append(next)
    try {
      if (!next.contentWindow) throw new Error('Missing frame')
      next.contentWindow.location.replace(url)
    } catch (error) {
      next.remove()
      throw error
    }
    frame?.remove()
    frame = next
    desktopWaitStarted = undefined
    workspace.dataset.guide = 'agent-online'
  }, (busy, failure) => {
    if (disposed) return
    // The listener briefly disappears. Keep the confirmation and the native
    // frame mounted so the returned pairing can reach this exact workspace.
    pollingPaused = busy
    switchFailure = failure || ''
    if (busy) {
      window.clearTimeout(timer)
      request?.abort()
      request = undefined
      checkAgain = false
    } else {
      checkVisible()
    }
  }, onServiceChange)
  let action: Action | undefined
  let request: AbortController | undefined
  let checkAgain = false
  let timer: number
  let failed: { action: Action; message: string } | undefined
  let desktopWarning = ''

  if (lifecycle) lifecycle.reselect = () => {
    // The embedded cross-origin client can fall back to its own pairing page.
    // Keep that document alive, including any unsent workspace draft.
    if (!workspace.hidden && workspace.dataset.connection !== 'local') returnToLocal()
  }

  function show(heading: string, description: string, next?: Action, error?: string) {
    workspace.hidden = true
    pairing.setWebUnavailable(false)
    meter.root.hidden = true
    status.removeAttribute('data-operation')
    desktopOption.hidden = next !== 'start'
    if (frame) frame.hidden = true
    status.hidden = false
    if (title.textContent !== heading) title.textContent = heading
    if (detail.textContent !== description) detail.textContent = description
    action = next
    if (failed?.action !== next) failed = undefined
    const message = failed?.message || error || switchFailure || ''
    if (errorText.textContent !== message) errorText.textContent = message
    errorBox.hidden = !message
    official.hidden = next !== 'download'
    if (errorBox.hidden || official.hidden) officialStatus.hidden = true
    actions.hidden = false
    retry.textContent = '重新检测'
    primary.hidden = !next
    primary.textContent = next ? labels[next] : ''
  }

  function showProgress(operation: Operation, transfer?: OrcaStatus['downloadProgress']) {
    const [heading, description] = progress[operation]
    if (operation === 'download' && transfer?.phase === 'verifying') {
      show('Orca 安装包已下载', '签名校验通过后即可安装。')
    } else {
      show(heading, description)
    }
    status.dataset.operation = operation
    if (operation === 'download') meter.update(transfer)
    actions.hidden = true
  }

  function detectionError(heading: string, message: string) {
    // Losing the YY status endpoint should never tear down an active Orca session.
    if (!frame || frame.hidden) show(heading, message)
  }

  function createFrame() {
    const child = document.createElement('iframe')
    child.className = 'orca-frame'
    child.title = 'Orca Agent 工作区'
    child.referrerPolicy = 'no-referrer'
    child.allow = ['clipboard-read', 'clipboard-write', 'microphone', 'fullscreen']
      .map(feature => feature + ' ' + orcaWeb.origin)
      .join('; ')
    return child
  }

  function connect() {
    pairing.setWebUnavailable(false)
    workspace.dataset.guide = 'agent-online'
    if (frame && !frame.hidden) return
    // Keep the same document across service restarts so Orca can reconnect with the draft intact.
    if (!frame) {
      frame = createFrame()
      frame.src = orcaWeb.href
      workspace.append(frame)
    }
    workspace.hidden = false
    frame.hidden = false
    failed = undefined
    status.hidden = true
  }

  function render(state: OrcaStatus) {
    if (state.available || !state.running || state.operation) desktopWaitStarted = undefined
    if (!state.available && !state.operation) desktopWarning = ''
    if (state.operation === 'stop' || state.operation === 'restart' || state.operation === 'switch-and-pair') {
      showProgress(state.operation)
    } else if (state.available && desktopWarning && !state.operation) {
      show('Orca 网页服务已就绪', '未能确认桌面窗口已打开。你可以继续使用网页版，稍后从设置中打开桌面端。', undefined, desktopWarning)
      retry.textContent = '继续使用网页版'
    } else if (state.available) {
      switchFailure = ''
      connect()
    } else if (state.operation) {
      showProgress(state.operation, state.downloadProgress)
    } else if (state.running) {
      desktopWaitStarted ??= performance.now()
      if (performance.now() - desktopWaitStarted < desktopGraceMs) {
        show('等待 Orca 网页服务', '网页服务就绪后可使用已有连接，首次配对请按提示操作。', undefined, state.error)
      } else {
        // Keep polling for a late start, but don't load the iframe or issue a
        // pairing request just because a desktop window exists.
        status.hidden = true
        if (frame) frame.hidden = true
        delete workspace.dataset.guide
        pairing.setWebUnavailable(true)
        workspace.hidden = false
      }
    } else if (!state.supported) {
      show('未连接到 Orca', '请在本机启动 Orca。自动下载和启动支持 Windows x64 和 ARM64。', undefined, state.error)
    } else if (state.installed) {
      show('Orca 已安装', startDetail(withDesktop.checked), 'start', state.error)
    } else if (state.downloaded) {
      show('Orca 已下载', '安装包已保存到“下载”文件夹。请打开安装向导完成安装。', 'install', state.error)
    } else {
      show('本机尚未安装 Orca', 'Agent 需要 Orca 提供本机服务。点击下载适用于这台电脑的 Windows 安装包。', 'download', state.error)
    }
  }

  async function refresh(submit?: Action) {
    if (disposed || pollingPaused || (request && !submit)) return
    window.clearTimeout(timer)
    request?.abort()
    const current = new AbortController()
    request = current
    const signal = (timeout = 35000) => AbortSignal.any([current.signal, AbortSignal.timeout(timeout)])
    let delay = 5000
    try {
      if (submit) {
        switchFailure = ''
        const launchBoth = submit === 'start' && withDesktop.checked
        const operation = launchBoth ? 'desktop' : submit
        desktopWarning = ''
        showProgress(operation)
        const error = await submitAction(operation, signal(launchBoth ? desktopTimeout : undefined))
        if (current.signal.aborted) return
        if (error) failed = { action: submit, message: error }
        if (error && launchBoth) desktopWarning = error
      }
      const response = await fetch('/api/orca/status', { cache: 'no-store', signal: signal() })
      if (!response.ok) {
        const result = await response.json()
        if (current.signal.aborted) return
        if (result.code === 'access-denied') {
          detectionError('无法检查 Orca 安装目录', result.error)
          return
        }
        throw new Error('YY status unavailable')
      }
      const state: OrcaStatus = await response.json()
      if (current.signal.aborted) return
      if (typeof state?.available !== 'boolean') throw new Error('Invalid status result')
      render(state)
      if (state.operation === 'download') delay = 700
      else if (state.operation) delay = 1500
      else if (state.available) delay = 20000
      else if (state.running && workspace.hidden) delay = 1500
    } catch {
      if (!current.signal.aborted) detectionError('无法检测本机 Orca', '请确认 YY 本机服务正在运行，然后重新检测。')
    } finally {
      if (!current.signal.aborted) {
        request = undefined
        timer = window.setTimeout(checkVisible, checkAgain ? 0 : delay)
        checkAgain = false
      }
    }
  }

  function checkVisible() {
    if (!document.hidden && panel.getClientRects().length) void refresh()
  }

  function onServiceChange() {
    if (request) checkAgain = true
    else checkVisible()
  }

  primary.addEventListener('click', event => {
    if (!action || actions.hidden || event.detail > 1) return
    if (action === 'start' && withDesktop.checked && (!event.isTrusted || window.top !== window.self)) return
    void refresh(action)
  })
  retry.addEventListener('click', () => {
    failed = undefined
    switchFailure = ''
    desktopWarning = ''
    void refresh()
  })
  document.addEventListener('visibilitychange', checkVisible)
  serviceChanged.addEventListener('change', onServiceChange)
  const observer = new IntersectionObserver(checkVisible)
  container.append(panel)
  observer.observe(panel)
  void refresh()
  return () => {
    disposed = true
    if (lifecycle) delete lifecycle.reselect
    pairing.dispose()
    request?.abort()
    window.clearTimeout(timer)
    document.removeEventListener('visibilitychange', checkVisible)
    serviceChanged.removeEventListener('change', onServiceChange)
    observer.disconnect()
    panel.remove()
  }
}
