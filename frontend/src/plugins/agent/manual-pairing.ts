import { ArrowLeft, Cable, Server, Trash2 } from 'lucide'
import { icon } from '../../shared/bot-tools'
import { returnToLocal } from './service'

// Match Orca Web's three inputs, but never navigate to a pasted URL. Only
// the offer goes to the existing local Orca frame, in its URL fragment.
const maxCode = 128 * 1024
function readOffer(input: string) {
  if (input.length > maxCode + 1024) return
  let code = input.trim()
  try {
    if (/^https?:\/\//i.test(code)) {
      const link = new URL(code)
      if (!link.pathname.endsWith('/web-index.html')) return
      code = new URLSearchParams(link.hash.slice(1)).get('pairing')?.trim() ?? ''
    }
    if (/^orca:\/\//i.test(code)) {
      const link = new URL(code)
      if (link.host !== 'pair' || link.username || link.password || !['', '/'].includes(link.pathname)) return
      code = link.searchParams.get('code') || link.hash.slice(1)
    }
    if (!code || code.length > maxCode || !/^[\w+/-]+={0,2}$/.test(code)) return
    const raw = atob(code.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, ''))
    const offer = JSON.parse(new TextDecoder().decode(Uint8Array.from(raw, ch => ch.charCodeAt(0))))
    if (offer?.v !== 2 || typeof offer.endpoint !== 'string' ||
        typeof offer.deviceToken !== 'string' || !offer.deviceToken ||
        typeof offer.publicKeyB64 !== 'string' || !offer.publicKeyB64) return
    const endpoint = new URL(offer.endpoint.replace(/^http(s?):\/\//, 'ws$1://'))
    if (!['ws:', 'wss:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) return
    if (offer.scope === 'mobile') return { error: '这是移动端配对码，请使用 Orca 的浏览器访问链接。' }
    const safeCode = code.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return { pairing: 'orca://pair?code=' + safeCode, server: endpoint.origin, endpoint: offer.endpoint }
  } catch { return }
}

export function manualPairing(handoff: (pairing: string) => void) {
  const view = document.createElement('section')
  view.className = 'orca-pair orca-manual'
  view.setAttribute('aria-label', '手动配对')
  view.hidden = true
  view.innerHTML = `
    <form class="orca-pair-card" autocomplete="off">
      <header>
        <span class="orca-status-icon"></span>
        <h2 class="orca-status-title">Connect to Orca</h2>
        <button type="button" class="orca-pair-back">返回本机连接</button>
        <p>Paste a pairing URL from an Orca server that this browser can reach.</p>
      </header>
      <label>Server name
        <input value="Orca Server" readonly title="由 Orca 管理，修改名称请使用原生连接页" />
      </label>
      <label>Pairing URL or code
        <input class="orca-manual-code" autocomplete="off" autocapitalize="off" spellcheck="false"
               placeholder="orca://pair?code=..." aria-describedby="orca-manual-target orca-manual-error" />
      </label>
      <p id="orca-manual-target" role="status" hidden></p>
      <p id="orca-manual-error" role="alert" hidden></p>
      <footer>
        <button type="button" class="orca-manual-clear">清空输入</button>
        <button type="submit" disabled>Connect</button>
      </footer>
    </form>`
  const form = view.querySelector('form')!
  const back = view.querySelector<HTMLButtonElement>('.orca-pair-back')!
  const description = view.querySelector('header p')!
  const defaultDescription = description.textContent
  let desktop = false
  const input = view.querySelector<HTMLInputElement>('.orca-manual-code')!
  const clearButton = view.querySelector<HTMLButtonElement>('.orca-manual-clear')!
  const submit = view.querySelector<HTMLButtonElement>('[type=submit]')!
  const target = view.querySelector<HTMLElement>('[role=status]')!
  const error = view.querySelector<HTMLElement>('[role=alert]')!
  view.querySelector('.orca-status-icon')!.append(icon(Server, 18))
  back.prepend(icon(ArrowLeft, 15))
  clearButton.prepend(icon(Trash2, 15))
  submit.prepend(icon(Cable, 15))

  function update() {
    const offer = readOffer(input.value)
    target.textContent = offer?.server ? '请确认信任此服务器后再连接　' + offer.server : ''
    target.hidden = !target.textContent
    submit.disabled = !input.value.trim()
    error.hidden = true
    input.removeAttribute('aria-invalid')
  }
  function setDesktop(enabled: boolean) {
    desktop = enabled
    description.textContent = enabled
      ? '桌面端已在提供网页服务。请在 Orca 的「共享此电脑」中选择「此电脑」，点击「创建链接」，再把链接粘贴到下方。'
      : defaultDescription
    update()
  }
  function clear() {
    input.value = ''
    update()
  }
  function fail(message: string) {
    error.textContent = message
    error.hidden = false
    input.setAttribute('aria-invalid', 'true')
    input.focus()
  }
  back.onclick = returnToLocal
  view.onkeydown = event => {
    if (event.key === 'Escape' && !event.isComposing) returnToLocal()
  }
  clearButton.onclick = () => { clear(); input.focus() }
  input.oninput = update
  form.onsubmit = event => event.preventDefault()
  submit.onclick = event => {
    event.preventDefault()
    if (view.hidden || !view.getClientRects().length || !event.isTrusted) return
    if (window.top !== window.self) return fail('请直接在浏览器中打开本机 YY 后配对。')
    const offer = readOffer(input.value)
    if (!offer?.pairing) return fail(offer?.error || '请粘贴完整的 Orca 浏览器链接、访问链接或配对码。')
    if (desktop && offer.endpoint !== 'ws://127.0.0.1:6768') {
      return fail('请选择「此电脑」，使用本机 127.0.0.1:6768 的配对链接。')
    }
    try {
      handoff(offer.pairing)
    } catch {
      fail('无法打开 Orca，请检查本机服务后重试。')
    }
  }
  return { view, clear, setDesktop, focus: () => back.focus() }
}
