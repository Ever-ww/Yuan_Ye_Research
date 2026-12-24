import { connection, orcaWeb, returnToLocal, serviceChanged, submitAction, type OrcaStatus } from './service'
import { serviceButtons } from '../../shell/service-card'
import { openPlugin, type PluginLifecycle } from '../contract'
import './manager.css'

const progress = {
  'switch-and-pair': '正在切换后台并配对',
  start: '启动中', stop: '停止中', restart: '重启中', download: '下载中', install: '安装中', desktop: '正在打开桌面端',
}
type Command = 'start' | 'stop' | 'restart'

export function mount(container: HTMLElement, lifecycle?: PluginLifecycle) {
  return mountService(container, undefined, lifecycle).dispose
}

export function mountService(container: HTMLElement, onChange?: (state?: OrcaStatus) => void, lifecycle?: PluginLifecycle) {
  const section = document.createElement('section')
  section.className = 'orca-service yy-service'
  section.setAttribute('aria-label', 'Orca 后台服务')
  section.innerHTML = `
    <header>
      <h3>Orca 后台服务</h3>
      <span role="status">检测中</span>
    </header>
    <dl>
      <dt hidden>桌面版本</dt><dd class="orca-version" hidden></dd>
      <dt>地址</dt><dd><code>${orcaWeb.host}</code></dd>
      <dt>前端</dt><dd>Orca 自带网页</dd>
    </dl>
    <p class="orca-service-note yy-service-note" hidden></p>
    <div class="orca-service-pair" hidden>
      <span>需要重新连接？</span>
      <button type="button" name="showPair">打开连接页</button>
    </div>
    <p role="alert" hidden></p>
    <div class="orca-service-actions yy-service-actions">${serviceButtons}</div>
    <div class="orca-service-confirm" hidden>
      <p id="orca-service-warning" role="alert"></p>
      <div class="orca-service-actions yy-service-actions">
        <button type="button" name="cancel">取消</button>
        <button type="button" name="hide" hidden>仅隐藏</button>
        <button type="button" name="confirm" aria-describedby="orca-service-warning"></button>
      </div>
    </div>`
  const status = section.querySelector<HTMLElement>('[role="status"]')!
  const version = section.querySelector<HTMLElement>('.orca-version')!
  const note = section.querySelector<HTMLElement>('.orca-service-note')!
  const error = section.querySelector<HTMLElement>('[role="alert"]')!
  const actions = section.querySelector<HTMLElement>('.orca-service-actions')!
  const confirmation = section.querySelector<HTMLElement>('.orca-service-confirm')!
  const warning = confirmation.querySelector('p')!
  const button = (name: string) => section.querySelector<HTMLButtonElement>('button[name="' + name + '"]')!
  const start = button('start')
  const stop = button('stop')
  const restart = button('restart')
  const pairRow = section.querySelector<HTMLElement>('.orca-service-pair')!
  const showPair = button('showPair')
  function refreshConnection() {
    pairRow.hidden = !state?.available || !!state.operation || connection.view === 'local'
  }
  showPair.onclick = () => {
    openPlugin(section, 'agent')
    returnToLocal()
  }
  connection.events.addEventListener('change', refreshConnection)
  const confirm = button('confirm')
  const cancel = button('cancel')
  let state: OrcaStatus | undefined
  let pending: { action: 'stop' | 'restart'; instanceId: string; commit?: () => void } | undefined
  let actionError: string | undefined
  let timer: number
  let request: AbortController | undefined
  let disposed = false

  function dismiss() {
    if (!pending) return
    const previous = button(pending.action)
    pending = undefined
    confirmation.hidden = true
    actions.hidden = false
    if (confirmation.contains(document.activeElement)) previous.focus()
  }

  function ask(action: 'stop' | 'restart', commit?: () => void) {
    if (!state?.canStop || !state.instanceId || state.operation) return
    // Bind the confirmation to this instance even if a poll finishes while the user is reading.
    pending = { action, instanceId: state.instanceId, commit }
    button('hide').hidden = !commit
    const label = action === 'restart' ? '重启' : '停止'
    warning.textContent = commit
      ? '停止 Orca 会中断 Agent 任务和其他插件的 Bot 连接。选「仅隐藏」可保留后台。'
      : label + '将直接结束 Orca 后台进程，断开连接并可能中断任务。请先保存工作。'
    confirm.textContent = commit ? '停用并停止' : '确认' + label
    actions.hidden = true
    confirmation.hidden = false
    cancel.focus()
  }

  function render(next?: OrcaStatus, problem?: string) {
    state = next
    refreshConnection()
    onChange?.(next)
    const busy = next?.operation
    const online = next?.available
    const managed = Boolean(online && next?.canStop && next.instanceId && !busy)
    if (pending && (!managed || pending.instanceId !== next?.instanceId || (pending.commit && !next?.ownedBySession))) {
      dismiss()
      actionError = '服务状态已变化，操作已取消。'
    }
    const label = !next ? '检测失败' : busy ? progress[busy] : online ? '运行中'
      : next.running ? '网页未就绪' : !next.supported ? '不可用' : next.installed ? '已停止' : '未安装'
    if (status.textContent !== label) status.textContent = label
    status.dataset.state = busy ? 'busy' : online ? 'online' : 'offline'
    start.disabled = !next?.supported || !next.installed || online || next.running || !!busy
    stop.disabled = restart.disabled = !managed
    note.textContent = !next || busy ? '' : online && !managed ? '当前实例仅供连接，YY 无法停止或重启它。'
      : !online && next.running ? '检测到桌面窗口。请打开 Agent，若网页持续未就绪，可点「连接本机 Orca」检查能否切换到后台。'
      : next.ownedBySession ? '关闭 YY 启动窗口会停止此后台，可能中断任务。请先保存工作。'
      : !start.disabled ? '由此启动的后台会随 YY 启动窗口退出。'
      : !online && next.supported && !next.installed ? '请先在 Agent 中安装 Orca。' : ''
    note.hidden = !note.textContent
    const message = problem || actionError || next?.error || ''
    if (error.textContent !== message) error.textContent = message
    error.hidden = !message
  }

  async function poll() {
    const current = new AbortController()
    request = current
    try {
      const response = await fetch('/api/orca/status?manage=1', {
        cache: 'no-store', signal: AbortSignal.any([current.signal, AbortSignal.timeout(15000)]),
      })
      const next: OrcaStatus = await response.json()
      if (current.signal.aborted) return
      if (!response.ok || typeof next?.available !== 'boolean') {
        render(undefined, next?.error || '无法检测 Orca，稍后将自动重试。')
      } else {
        const changed = state && (state.operation !== next.operation || state.available !== next.available || state.running !== next.running)
        render(next)
        if (changed) serviceChanged.dispatchEvent(new Event('change'))
      }
    } catch {
      if (!current.signal.aborted) render(undefined, '无法连接 YY，稍后将自动重试。')
    } finally {
      if (!current.signal.aborted) timer = window.setTimeout(poll, state?.operation ? 1200 : 5000)
    }
  }

  async function run(action: Command, instanceId?: string, commit?: () => void) {
    if (!state || state.operation || button(action).disabled) return
    window.clearTimeout(timer)
    request?.abort()
    actionError = undefined
    dismiss()
    render({ ...state, operation: action, error: undefined })
    // Once confirmed, closing the dialog should not cancel a request that is already in flight.
    actionError = await submitAction(action, AbortSignal.timeout(15000), instanceId)
    if (!actionError) commit?.()
    serviceChanged.dispatchEvent(new Event('change'))
    if (!disposed) void poll()
  }

  start.addEventListener('click', () => { void run('start') })
  stop.addEventListener('click', () => ask('stop'))
  restart.addEventListener('click', () => ask('restart'))
  cancel.addEventListener('click', dismiss)
  button('hide').onclick = () => {
    const commit = pending?.commit
    dismiss()
    commit?.()
  }
  confirm.addEventListener('click', () => {
    if (pending) void run(pending.action, pending.instanceId, pending.commit)
  })
  if (lifecycle) lifecycle.toggle = (enable, commit) => {
    if (state?.operation || pending) return
    // Orca is shared with the paper tools. Never stop a discovered desktop
    // or a server owned by a different YY session from the plugin switch.
    if (!enable && state?.ownedBySession && state.canStop && state.instanceId) ask('stop', commit)
    else if (enable && state && !start.disabled) void run('start', undefined, commit)
    else commit()
  }
  section.addEventListener('keydown', event => {
    if (event.key === 'Escape' && pending) {
      event.preventDefault()
      dismiss()
    }
  })
  container.append(section)
  void poll()
  return {
    showVersion(value: string) {
      version.previousElementSibling!.removeAttribute('hidden')
      version.hidden = false
      version.textContent = value
    },
    refresh() {
      if (disposed || state?.operation) return
      request?.abort()
      window.clearTimeout(timer)
      void poll()
    },
    dispose() {
      disposed = true
      if (lifecycle) delete lifecycle.toggle
      connection.events.removeEventListener('change', refreshConnection)
      request?.abort()
      window.clearTimeout(timer)
      section.remove()
    },
  }
}
