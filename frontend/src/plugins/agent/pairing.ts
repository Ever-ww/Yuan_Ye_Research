import { ArrowRight, ChevronDown, KeyRound, Link2 } from 'lucide'
import { icon } from '../../shared/bot-tools'
import agentIcon from './icon.svg?url'
import { manualPairing } from './manual-pairing'
import { connection, openWorkspace, orcaWeb, showConnection } from './service'

export function pairingView(id: 'orca-pair-guide' | 'orca-pair-example') {
  const view = document.createElement('section')
  view.className = 'orca-pair'
  view.setAttribute('aria-label', '本机配对')
  view.innerHTML = `
    <div class="orca-pair-card">
      <div class="orca-pair-header">
        <div class="orca-status-icon"><img alt=""></div>
        <div class="orca-pair-copy" id="${id}">
          <h2 class="orca-status-title">本机 Orca 已就绪</h2>
          <p class="orca-status-detail">从 YY 启动 Orca 时无需填写配对码。连接后，此浏览器可在本机执行命令。</p>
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
      <div class="orca-pair-options">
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
) {
  const view = pairingView('orca-pair-guide')
  const form = manualPairing(handoff)
  const button = (name: string) => view.querySelector<HTMLButtonElement>('.orca-pair-' + name)!
  const connect = button('action')
  const manual = button('manual')
  const existing = button('existing')
  const resume = button('resume')
  const restore = view.querySelector<HTMLElement>('.orca-pair-restore')!
  const remember = restore.querySelector('input')!
  const open = button('open')
  const label = connect.querySelector('span')!
  const wait = view.querySelector<HTMLElement>('.orca-pair-wait')!
  const elapsed = wait.querySelector<HTMLElement>('.orca-time')!
  const intro = view.querySelector<HTMLElement>('.orca-status-detail')!
  const error = view.querySelector<HTMLElement>('[role="alert"]')!
  let pending: AbortController | undefined
  let visited = connection.view === 'workspace'
  remember.checked = visited

  function expandExisting(expanded: boolean) {
    existing.setAttribute('aria-expanded', String(expanded))
    restore.hidden = !expanded
  }

  function render() {
    container.dataset.connection = connection.view
    view.hidden = connection.view !== 'local'
    form.view.hidden = connection.view !== 'manual'
    existing.hidden = visited
    resume.hidden = !visited
    connect.disabled = manual.disabled = existing.disabled = resume.disabled = open.disabled = remember.disabled = !!pending
    intro.hidden = !!pending
    wait.hidden = !pending
    connect.setAttribute('aria-busy', String(!!pending))
    label.textContent = pending ? '正在连接…' : '连接本机 Orca'
  }

  function changeView() {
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
    remember.checked = true
    openWorkspace(true)
    view.dispatchEvent(new CustomEvent('agent:paired', { bubbles: true }))
  }

  async function authorize() {
    if (pending || view.hidden || container.hidden) return
    error.hidden = true
    const controller = pending = new AbortController()
    const started = performance.now()
    elapsed.textContent = ''
    const timer = window.setInterval(() => {
      elapsed.textContent = '已等待 ' + Math.floor((performance.now() - started) / 1000) + ' 秒'
    }, 1000)
    render()
    try {
      const response = await fetch('/api/orca/pair', {
        method: 'POST', headers: { 'X-YY-Action': '1' }, cache: 'no-store', redirect: 'error',
        // Allow for both Windows checks (30 s each), CLI (12 s) and the web probe.
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(85000)]),
      })
      const result = await response.json().catch(() => null)
      if (controller.signal.aborted) return
      if (response.status === 409 && result?.code === 'desktop-running') {
        // Desktop already serves the web client. Its native "This computer"
        // option can pair locally without asking the CLI to widen the listener.
        form.setDesktop(true)
        showConnection('manual')
        return
      }
      if (!response.ok || result?.ok !== true || typeof result.pairing !== 'string' ||
          !/^orca:\/\/pair\?code=[\w-]+$/.test(result.pairing)) {
        error.textContent = response.status === 404 || !result
          ? '当前 YY 后台不支持本机配对。请保存工作，退出旧版 YY 后再启动新版。'
          : result.error || '未取得有效配对链接，请检查本机 Orca。'
        error.hidden = false
        return
      }
      handoff(result.pairing)
    } catch {
      if (controller.signal.aborted) return
      error.textContent = '未能确认配对结果。请检查本机服务后重试，或选择手动配对。'
      error.hidden = false
    } finally {
      window.clearInterval(timer)
      pending = undefined
      render()
    }
  }

  connect.onclick = event => {
    if (window.top !== window.self) {
      error.textContent = '请直接在浏览器中打开本机 YY 后配对。'
      error.hidden = false
    } else if (event.isTrusted) void authorize()
  }
  manual.onclick = () => {
    form.setDesktop(false)
    showConnection('manual')
  }
  existing.onclick = () => expandExisting(restore.hidden)
  open.onclick = resume.onclick = () => openWorkspace(remember.checked)
  container.append(view, form.view)
  connection.events.addEventListener('change', changeView)
  render()
  return () => {
    connection.events.removeEventListener('change', changeView)
    pending?.abort()
    form.clear()
    form.view.remove()
    view.remove()
  }
}
