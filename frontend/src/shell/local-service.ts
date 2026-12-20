import { serviceButtons } from './service-card'
import type { AvailablePlugin, PluginLifecycle } from '../plugins/contract'

const labels = {
  idle: '按需启动', running: '运行中', stopped: '已停止', starting: '启动中',
  stopping: '停止中', restarting: '重启中', error: '启动失败',
}
const commands = { start: '启动', stop: '停止', restart: '重启', disable: '停用' }
const transition = { start: 'starting', stop: 'stopping', restart: 'restarting', disable: 'stopping' } as const
type Command = keyof typeof commands
type Status = { state: keyof typeof labels; address?: string; live?: boolean; busy: boolean; detail?: string }
const isChanging = (state?: Status['state']) =>
  state === 'starting' || state === 'stopping' || state === 'restarting'
type Hooks = {
  enabled(): boolean
  enable(value: boolean): void
  paused(value: boolean): void
  lifecycle(): PluginLifecycle | undefined
}

export function createLocalService(plugin: AvailablePlugin, toggle: HTMLButtonElement, hooks: Hooks) {
  const url = '/api/yy/services/' + encodeURIComponent(plugin.id)
  const key = 'yy.service.' + plugin.id
  const name = plugin.name
  const card = document.createElement('section')
  card.className = 'yy-service yy-local-service'
  card.setAttribute('aria-label', name + ' 后台服务')
  card.innerHTML = `
    <header><h3></h3><span role="status"></span></header>
    <dl><dt>地址</dt><dd><code></code></dd></dl>
    <p class="yy-service-note" hidden></p>
    <div class="yy-service-actions">${serviceButtons}</div>
    <div class="yy-confirm" hidden>
      <p></p>
      <div class="yy-service-actions">
        <button type="button" name="cancel">取消</button>
        <button type="button" name="confirm"></button>
      </div>
    </div>
    <p role="alert" hidden></p>`
  card.querySelector('h3')!.textContent = name + ' 后台服务'
  const address = card.querySelector('code')!
  const status = card.querySelector<HTMLElement>('[role=status]')!
  const note = card.querySelector<HTMLElement>('.yy-service-note')!
  const error = card.querySelector<HTMLElement>('[role=alert]')!
  const actions = card.querySelector<HTMLElement>('.yy-service-actions')!
  const confirm = card.querySelector<HTMLElement>('.yy-confirm')!
  const warning = confirm.querySelector('p')!
  warning.id = 'service-warning-' + plugin.id
  const button = (id: string) => card.querySelector<HTMLButtonElement>('button[name="' + id + '"]')!
  button('confirm').setAttribute('aria-describedby', warning.id)

  const placeholder = document.createElement('section')
  placeholder.className = 'plugin-panel empty-state yy-service-pause'
  placeholder.innerHTML = '<h1></h1><p hidden></p><button type="button" class="empty-action"></button>'
  const start = placeholder.querySelector('button')!
  const hint = placeholder.querySelector('p')!
  let current: Status | undefined
  let problem = ''
  let pending: Command | undefined
  let working: Command | undefined
  let request: AbortController | undefined
  let timer: number
  let visible = false
  let paused = false

  function render() {
    const state = working ? transition[working] : current?.state
    const changing = isChanging(state)
    const listening = state === 'running' ? current?.address : undefined
    address.textContent = listening || '—'
    address.title = listening ? 'http://' + listening : ''
    const unavailable = !current || changing
    const label = state ? labels[state] : problem ? '检测失败' : '检测中'
    status.textContent = label
    status.dataset.state = changing ? 'busy' : state === 'running' ? 'online' :
      state === 'error' || !state && problem ? 'error' : 'offline'
    note.textContent = changing ? '' : current?.busy ? '正在处理请求，完成后可停止或重启。'
      : current?.live ? '实时连接已开启' : ''
    note.hidden = !note.textContent || !!pending
    toggle.disabled = unavailable || !!pending
    button('start').disabled = unavailable || state === 'running'
    button('stop').disabled = button('restart').disabled = state !== 'running' || !!current?.busy
    actions.hidden = !!pending
    confirm.hidden = !pending
    error.textContent = problem || current?.detail || ''
    error.hidden = !error.textContent || !!pending
    placeholder.querySelector('h1')!.textContent = name + ' 后台' + label
    hint.textContent = error.textContent
    hint.hidden = !hint.textContent
    start.textContent = '启动 ' + name + ' 后台'
    start.disabled = changing
  }

  function suspend(value: boolean) {
    if (value === paused) return
    paused = value
    hooks.paused(value)
  }

  function sync(next: Status) {
    current = next
    if (next.state === 'stopped' || next.state === 'error') suspend(true)
    else if (next.state === 'running' || next.state === 'idle') suspend(false)
  }

  function schedule() {
    window.clearTimeout(timer)
    if (visible && !working && !pending) timer = window.setTimeout(refresh,
      current?.busy || isChanging(current?.state) ? 1200 : 5000)
  }

  async function refresh() {
    if (working || pending) return
    request?.abort()
    const check = request = new AbortController()
    try {
      const response = await fetch(url, {
        cache: 'no-store', redirect: 'error', signal: AbortSignal.any([check.signal, AbortSignal.timeout(10000)]),
      })
      const next = await response.json().catch(() => null)
      if (check.signal.aborted) return
      if (!next || !Object.hasOwn(labels, next.state)) {
        current = undefined
        problem = '请退出并重新启动 YY，以加载后台管理功能。'
      } else {
        if (!current || !response.ok) problem = next.detail || ''
        sync(next)
      }
    } catch {
      if (check.signal.aborted) return
      current = undefined
      problem = '无法检测后台，正在等待 YY 恢复连接。'
    } finally {
      if (!check.signal.aborted) { render(); schedule() }
    }
  }

  async function run(command: Command, confirmLive = false) {
    if (working) return
    pending = undefined
    problem = ''
    request?.abort()
    window.clearTimeout(timer)
    working = command
    render()
    const action = command === 'disable' ? 'stop' : command
    try {
      if (command !== 'start') await hooks.lifecycle()?.prepare?.(command)
      // A submitted command belongs to the service, not the open dialog.
      const response = await fetch(url, {
        method: 'POST', cache: 'no-store', redirect: 'error',
        headers: { 'X-YY-Action': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...(confirmLive ? {confirmLive:true} : {}) }),
      })
      const result = await response.json().catch(() => null)
      if (result && Object.hasOwn(labels, result.state)) sync(result)
      if (!response.ok || result?.state !== (action === 'stop' ? 'stopped' : 'running')) {
        problem = result?.detail || '未确认操作结果，请重新检测后台。'
        return
      }
      if (command === 'disable') hooks.enable(false)
      if (action !== 'stop') {
        if (!hooks.enabled()) hooks.enable(true)
        else hooks.lifecycle()?.resumed?.()
      }
      // Other tabs only reconcile. A storage notification never issues a second command.
      try { localStorage.setItem(key, action === 'stop' ? 'stopped' : String(Date.now())) } catch {}
    } catch (cause) {
      problem = cause instanceof Error && !(cause instanceof TypeError) ? cause.message
        : '未收到 YY 的回复，请先核对后台状态。'
    } finally {
      working = undefined
      render()
      schedule()
    }
  }

  function choose(command: Command) {
    if (working || pending) return
    if (command === 'start' || !current?.live) return void run(command)
    request?.abort()
    window.clearTimeout(timer)
    pending = command
    warning.textContent = commands[command] + '将断开 ' + name + ' 的实时连接。下次使用时需重新连接。'
    button('confirm').textContent = '确认' + commands[command]
    render()
    button('cancel').focus()
  }

  function dismiss() {
    if (!pending) return
    const focus = pending === 'disable' ? toggle : button(pending)
    pending = undefined
    render()
    focus.focus()
    schedule()
  }
  start.onclick = button('start').onclick = () => choose('start')
  button('stop').onclick = () => choose('stop')
  button('restart').onclick = () => choose('restart')
  button('cancel').onclick = dismiss
  button('confirm').onclick = () => { if (pending) void run(pending, true) }
  card.onkeydown = event => {
    if (event.key === 'Escape' && pending) { event.preventDefault(); dismiss() }
  }
  window.addEventListener('storage', event => {
    if (event.key !== key) return
    void refresh().then(() => {
      if (current?.state === 'running') hooks.lifecycle()?.resumed?.()
    })
  })
  return {
    placeholder,
    toggle() { choose(hooks.enabled() ? 'disable' : 'start') },
    restore() {
      try {
        if (hooks.enabled() && localStorage.getItem(key) === 'stopped') {
          suspend(true)
          render()
          void refresh()
        }
      } catch {}
    },
    mount(item: HTMLElement) {
      visible = true
      item.append(card)
      if (!working) {
        current = undefined
        problem = ''
        void refresh()
      }
      render()
      return () => {
        visible = false
        pending = undefined
        request?.abort()
        window.clearTimeout(timer)
        card.remove()
      }
    },
  }
}
