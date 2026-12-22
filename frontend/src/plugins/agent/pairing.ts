import { orcaWeb, pairHint, setPairHint } from './service'

const hintDuration = 8000

// YY and Orca use different origins. Only Orca can tell if this browser already
// has a grant. Never infer authorization from a page load or a polling timeout.
export function pairingView(id: 'orca-pair-guide' | 'orca-pair-example') {
  const bar = document.createElement('section')
  bar.className = 'orca-pair'
  bar.setAttribute('aria-label', '本机配对')
  bar.innerHTML = `
    <div class="orca-pair-copy" id="${id}">
      <strong>首次连接或换了浏览器？<span>无需填写下方表单</span></strong>
      <span>点击「连接本机 Orca」会刷新 Agent，并允许此浏览器在本机执行命令。</span>
      <div class="orca-pair-wait" hidden>
        <span role="status">正在核对 Orca 签名和本机连接，请稍候。</span>
        <span class="orca-time" aria-hidden="true"></span>
      </div>
      <p role="alert" hidden></p>
    </div>
    <button type="button" class="orca-pair-action" data-guide="agent-connect" aria-describedby="${id}">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M10 13a5 5 0 0 0 7.6.6l3-3a5 5 0 0 0-7.1-7.1l-1.7 1.7M14 11a5 5 0 0 0-7.6-.6l-3 3a5 5 0 0 0 7.1 7.1l1.7-1.7"/>
      </svg>
      <span>连接本机 Orca</span>
    </button>
    <button type="button" class="orca-pair-hide" aria-label="隐藏配对提示" title="提示会自动收起。可在「插件 → Agent」中重新显示">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg>
    </button>`
  return bar
}

export function mountPairing(container: HTMLElement, navigate: (url: string) => void) {
  const bar = pairingView('orca-pair-guide')
  const [connect, hide] = bar.querySelectorAll('button')
  const label = connect.querySelector('span')!
  const wait = bar.querySelector<HTMLElement>('.orca-pair-wait')!
  const elapsed = wait.querySelector<HTMLElement>('.orca-time')!
  const intro = bar.querySelector<HTMLElement>('.orca-pair-copy > span')!
  const error = bar.querySelector('p')!
  let pending: AbortController | undefined
  let inView = false
  let frameLoaded = false
  let hideTimer: number | undefined
  let focusTimer: number | undefined

  // A first-visit guide, not a connection indicator. Auto-dismiss only for
  // this tab, never by issuing another pairing request or reloading the frame.
  function canDismiss() {
    return inView && frameLoaded && !bar.hidden && !pending && error.hidden && !document.hidden && document.hasFocus() &&
      !document.querySelector('[data-tour-running]') &&
      bar.getClientRects().length > 0 && !bar.matches(':hover, :focus-within')
  }

  function scheduleHide() {
    window.clearTimeout(hideTimer)
    if (!canDismiss() || pairHint.requested) return
    hideTimer = window.setTimeout(() => {
      if (canDismiss() && !pairHint.requested) setPairHint(false, 'tab')
    }, hintDuration)
  }

  function onBlur() {
    window.clearTimeout(hideTimer)
    window.clearTimeout(focusTimer)
    // Let the click finish before resizing the iframe. Losing focus to
    // another browser window or switching tabs should not dismiss the tip.
    focusTimer = window.setTimeout(() => {
      const active = document.activeElement
      if (canDismiss() && active instanceof HTMLIFrameElement && active.parentElement === container) {
        setPairHint(false, 'tab')
      }
    }, 250)
  }

  function render() {
    bar.hidden = !pending && !pairHint.visible
    if (bar.hidden) error.hidden = true
    connect.disabled = hide.disabled = !!pending
    intro.hidden = !!pending
    wait.hidden = !pending
    connect.setAttribute('aria-busy', String(!!pending))
    label.textContent = pending ? '正在连接…' : '连接本机 Orca'
    scheduleHide()
  }

  async function authorize() {
    if (pending || bar.hidden) return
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
      if (!response.ok || result?.ok !== true || typeof result.pairing !== 'string' ||
          !/^orca:\/\/pair\?code=[\w-]+$/.test(result.pairing)) {
        error.textContent = response.status === 404 || !result
          ? '当前 YY 后台不支持本机配对。请保存工作，退出旧版 YY 后再启动新版。'
          : result.error || '未取得有效配对链接，请检查本机 Orca。'
        error.hidden = false
        return
      }
      // A fragment stays out of HTTP requests. Orca consumes it on first load.
      const target = new URL(orcaWeb)
      target.hash = new URLSearchParams({ pairing: result.pairing }).toString()
      navigate(target.href)
      setPairHint(false)
      bar.dispatchEvent(new CustomEvent('agent:paired', { bubbles: true }))
    } catch {
      if (controller.signal.aborted) return
      error.textContent = '未能确认配对结果。请检查本机服务后重试，或使用下方的手动配对。'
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
  hide.onclick = () => setPairHint(false)
  container.append(bar)
  const events = new AbortController()
  const options = { signal: events.signal }
  const observer = new IntersectionObserver(([entry]) => {
    inView = entry.isIntersecting
    scheduleHide()
  })
  observer.observe(bar)
  // Don't count time spent waiting for the initial Web document to load.
  container.addEventListener('load', event => {
    if (!(event.target instanceof HTMLIFrameElement)) return
    frameLoaded = true
    scheduleHide()
  }, { ...options, capture: true })
  bar.addEventListener('pointerenter', scheduleHide, options)
  bar.addEventListener('pointerleave', scheduleHide, options)
  bar.addEventListener('focusin', scheduleHide, options)
  bar.addEventListener('focusout', scheduleHide, options)
  window.addEventListener('blur', onBlur, options)
  window.addEventListener('focus', scheduleHide, options)
  document.addEventListener('visibilitychange', scheduleHide, options)
  document.addEventListener('yy:tour-end', scheduleHide, options)
  pairHint.events.addEventListener('change', render, options)
  render()
  return () => {
    events.abort()
    observer.disconnect()
    window.clearTimeout(hideTimer)
    window.clearTimeout(focusTimer)
    pending?.abort()
    bar.remove()
  }
}
