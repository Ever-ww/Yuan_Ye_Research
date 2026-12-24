import { ArrowRight, ChevronDown, KeyRound, Link2 } from 'lucide'
import { icon } from '../../shared/bot-tools'
import agentIcon from './icon.svg?url'
import { manualPairing } from './manual-pairing'
import { connection, openWorkspace, orcaWeb, showConnection } from './service'

const unconfirmed = '无法确认 Orca 的连接状态，请检查本机服务后重试。'

export function pairingView(id: 'orca-pair-guide' | 'orca-pair-example') {
  const view = document.createElement('section')
  view.className = 'orca-pair'
  view.setAttribute('aria-label', '本机配对')
  view.innerHTML = `
    <div class="orca-pair-card" data-guide="agent-switch">
      <div class="orca-pair-header">
        <div class="orca-status-icon"><img alt=""></div>
        <div class="orca-pair-copy" id="${id}">
          <h2 class="orca-status-title">本机 Orca 已就绪</h2>
          <p class="orca-status-detail">连接本机无需填写配对码。连接后，此浏览器可在本机执行命令。</p>
          <div class="orca-pair-wait" hidden>
            <span role="status">正在核对 Orca 签名和本机连接，请稍候。</span>
            <span class="orca-time" aria-hidden="true"></span>
          </div>
          <p class="orca-pair-error" role="alert" hidden></p>
        </div>
      </div>
      <button type="button" class="orca-pair-action" data-guide="agent-connect" aria-describedby="${id}">
        <span>连接本机 Orca</span>
      </button>
      <div class="orca-pair-switch" hidden>
        <button type="button" class="orca-pair-cancel" aria-describedby="${id}">取消</button>
        <button type="button" class="orca-pair-confirm" aria-describedby="${id}">一键切换到后台</button>
      </div>
      <div class="orca-pair-options">
        <button type="button" class="orca-pair-recheck" hidden>重新检测</button>
        <button type="button" class="orca-pair-manual">手动配对</button>
        <button type="button" class="orca-pair-existing" aria-expanded="false" aria-controls="${id}-existing">已有配对？</button>
        <button type="button" class="orca-pair-resume" hidden>返回工作区</button>
      </div>
      <div class="orca-pair-restore" id="${id}-existing" hidden>
        <p>仅适用于已在此浏览器配对的用户。若 Orca 仍要求配对，再点左侧「Agent」即可返回。</p>
        <label><input type="checkbox">下次直接进入工作区</label>
        <button type="button" class="orca-pair-open">使用已有连接</button>
      </div>
    </div>`
  view.querySelector('img')!.src = agentIcon
  view.querySelector('.orca-pair-action')!.prepend(icon(Link2, 19))
  view.querySelector('.orca-pair-manual')!.prepend(icon(KeyRound, 15))
  view.querySelector('.orca-pair-existing')!.append(icon(ChevronDown, 15))
  view.querySelector('.orca-pair-resume')!.append(icon(ArrowRight, 15))
  view.querySelector('.orca-pair-open')!.append(icon(ArrowRight, 15))
  return view
}

export function mountPairing(
  container: HTMLElement,
  navigate: (url: string) => void,
  pausePolling: (busy: boolean, failure?: string) => void,
  recheck: () => void,
) {
  const view = pairingView('orca-pair-guide')
  const form = manualPairing(handoff)
  const button = (name: string) => view.querySelector<HTMLButtonElement>('.orca-pair-' + name)!
  const connect = button('action')
  const switchActions = view.querySelector<HTMLElement>('.orca-pair-switch')!
  const cancel = button('cancel')
  const confirm = button('confirm')
  const options = view.querySelector<HTMLElement>('.orca-pair-options')!
  const retry = button('recheck')
  const manual = button('manual')
  const existing = button('existing')
  const resume = button('resume')
  const restore = view.querySelector<HTMLElement>('.orca-pair-restore')!
  const remember = restore.querySelector('input')!
  const open = button('open')
  const label = connect.querySelector('span')!
  const wait = view.querySelector<HTMLElement>('.orca-pair-wait')!
  const progress = wait.querySelector<HTMLElement>('[role=status]')!
  const elapsed = wait.querySelector<HTMLElement>('.orca-time')!
  const title = view.querySelector<HTMLElement>('.orca-status-title')!
  const intro = view.querySelector<HTMLElement>('.orca-status-detail')!
  const initialTitle = title.textContent
  const initialIntro = intro.textContent
  const initialProgress = progress.textContent
  const error = view.querySelector<HTMLElement>('[role="alert"]')!
  let pending: AbortController | undefined
  // A challenge is valid only for the desktop instance just inspected. Never
  // put it in the DOM, persist it, or reuse it after a failed switch.
  let confirmId: string | undefined
  let switching = false
  let webUnavailable = false
  let visited = connection.view === 'workspace'
  remember.checked = visited

  function expandExisting(expanded: boolean) {
    existing.setAttribute('aria-expanded', String(expanded))
    restore.hidden = !expanded
  }

  function render() {
    // Preserve the user's preferred view and any manual input while the Web
    // entry is missing. Only the local connection flow can recover it.
    const current = webUnavailable ? 'local' : connection.view
    container.dataset.connection = current
    view.hidden = current !== 'local'
    form.view.hidden = current !== 'manual'
    retry.hidden = !webUnavailable
    manual.hidden = webUnavailable
    existing.hidden = webUnavailable || visited
    resume.hidden = webUnavailable || !visited
    retry.disabled = connect.disabled = manual.disabled = existing.disabled = resume.disabled = open.disabled = remember.disabled = !!pending
    switchActions.hidden = !confirmId
    connect.hidden = !!confirmId
    options.hidden = !!confirmId || switching
    title.textContent = confirmId ? '检测到 Orca 桌面端正在运行' : switching ? '正在切换到 Orca 后台'
      : webUnavailable ? 'Orca 网页服务未就绪' : initialTitle
    intro.textContent = confirmId
      ? '切换将关闭桌面端，启动后台并自动完成本机配对。正在运行的任务可能中断，请提前保存工作。'
      : webUnavailable
        ? '已检测到桌面窗口，但本机 6768 端口的网页还无法访问。点击连接可检查能否切换到后台，关闭窗口前会请你确认。配对后此浏览器可在本机执行命令。'
        : initialIntro
    progress.textContent = switching ? '正在等待桌面端退出、启动后台并配对，请稍候。' : initialProgress
    intro.hidden = !!pending
    wait.hidden = !pending
    connect.setAttribute('aria-busy', String(!!pending))
    label.textContent = switching ? '正在切换并配对…' : pending ? '正在连接…' : '连接本机 Orca'
  }

  function changeView() {
    confirmId = undefined
    error.hidden = true
    if (connection.view === 'workspace') {
      visited = true
      form.clear()
    }
    expandExisting(false)
    render()
    if (!container.getClientRects().length) return
    if (connection.view === 'manual') form.focus()
    else if (connection.view === 'local') connect.focus()
    else container.querySelector('iframe')?.focus()
  }

  function handoff(pairing: string) {
    // Orca consumes the fragment on startup. It never enters the HTTP request.
    const target = new URL(orcaWeb)
    target.hash = new URLSearchParams({ pairing }).toString()
    navigate(target.href)
    webUnavailable = false
    remember.checked = true
    openWorkspace(true)
    // Orca alone knows whether the cross-origin workspace accepted the offer.
    view.dispatchEvent(new CustomEvent('agent:pairing-submitted', { bubbles: true }))
  }

  async function authorize(confirmation?: string) {
    if (pending || view.hidden || container.hidden) return
    switching = !!confirmation
    confirmId = undefined
    expandExisting(false)
    error.hidden = true
    const controller = pending = new AbortController()
    const holdStatus = switching || webUnavailable
    const started = performance.now()
    elapsed.textContent = ''
    const timer = window.setInterval(() => {
      elapsed.textContent = '已等待 ' + Math.floor((performance.now() - started) / 1000) + ' 秒'
    }, 1000)
    render()
    try {
      const headers: Record<string, string> = { 'X-YY-Action': '1' }
      if (holdStatus) pausePolling(true)
      if (confirmation) headers['X-YY-Confirmation'] = confirmation
      const response = await fetch(switching ? '/api/orca/switch-and-pair' : '/api/orca/pair', {
        method: 'POST', headers, cache: 'no-store', redirect: 'error',
        // Switching also waits for graceful exit, startup and the new listener.
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(switching ? 240000 : 85000)]),
      })
      const result = await response.json().catch(() => null)
      if (controller.signal.aborted) return
      if (!switching && response.status === 409 && result?.code === 'desktop-running' &&
          typeof result.confirmId === 'string' &&
          /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(result.confirmId)) {
        confirmId = result.confirmId
        return
      }
      if (response.status === 200 && result?.ok === true && result.code !== 'desktop-running' &&
          typeof result.pairing === 'string' && /^orca:\/\/pair\?code=[\w-]+$/.test(result.pairing)) {
        handoff(result.pairing)
        return
      }
      const message = !response.ok && response.status !== 404 && result?.code !== 'desktop-running' &&
        typeof result?.error === 'string' && result.error.trim()
      error.textContent = message || unconfirmed
      error.hidden = false
    } catch {
      if (controller.signal.aborted) return
      error.textContent = switching ? '未能确认切换结果，请先检查 Orca 当前状态。' : unconfirmed
      error.hidden = false
    } finally {
      window.clearInterval(timer)
      pending = undefined
      switching = false
      render()
      if (holdStatus) pausePolling(false, error.hidden ? undefined : error.textContent || undefined)
      if (confirmId) cancel.focus()
    }
  }

  connect.onclick = event => {
    if (window.top !== window.self) {
      error.textContent = '请直接在浏览器中打开本机 YY 后配对。'
      error.hidden = false
    } else if (event.isTrusted && !confirmId) void authorize()
  }
  cancel.onclick = () => {
    confirmId = undefined
    render()
    connect.focus()
  }
  view.onkeydown = event => {
    if (event.key === 'Escape' && !event.isComposing && confirmId) cancel.click()
  }
  confirm.onclick = event => {
    if (window.top !== window.self || !event.isTrusted || event.detail > 1 ||
        !confirmId || !confirm.getClientRects().length) return
    void authorize(confirmId)
  }
  manual.onclick = () => showConnection('manual')
  retry.onclick = recheck
  existing.onclick = () => expandExisting(restore.hidden)
  open.onclick = resume.onclick = () => openWorkspace(remember.checked)
  container.append(view, form.view)
  connection.events.addEventListener('change', changeView)
  render()
  return {
    setWebUnavailable(value: boolean) {
      if (webUnavailable === value) return
      webUnavailable = value
      confirmId = undefined
      error.hidden = true
      expandExisting(false)
      render()
    },
    dispose() {
      connection.events.removeEventListener('change', changeView)
      confirmId = undefined
      pending?.abort()
      form.clear()
      form.view.remove()
      view.remove()
    },
  }
}
