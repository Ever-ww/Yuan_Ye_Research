import { CircleAlert, LoaderCircle, Plug, PlugZap, createElement } from 'lucide'
import { api, request } from './api'
import './orca-live.css'

// Keep consent, connection and revocation independent between the two Bots.
function channel(kind: 'ask' | 'translate', service: typeof api.orcaLive) {
  const bot = kind === 'ask' ? '小释' : '小译'
  const labelText = kind === 'ask' ? '实时问答' : '实时译文'
  const changes = new EventTarget()
  let mode: 'checking' | 'ordinary' | 'live' | 'revoking' | 'unknown' = 'checking'
  let busy = ''
  let notice = ''
  let sequence = 0
  let pairing: Promise<void> | undefined
  let checking: Promise<void> | undefined
  // Only 小释 offers pairing on first use. 小译 uses the existing connection
  // or ordinary output until the user explicitly clicks the plug.
  const key = 'yy.read.ordinary.ask'
  let ordinary = false
  if (kind === 'ask') {
    try { ordinary = sessionStorage.getItem(key) === '1' } catch { /* private window */ }
  }
  function rememberOrdinary(value: boolean) {
    if (kind !== 'ask') return
    ordinary = value
    try {
      if (value) sessionStorage.setItem(key, '1')
      else sessionStorage.removeItem(key)
    } catch { /* Keep the in-memory choice. */ }
  }

  async function update(connect?: boolean) {
    if (busy) return
    const version = ++sequence
    if (connect !== undefined) {
      busy = connect ? '正在连接' + labelText + '…' : '正在撤销配对…'
      changes.dispatchEvent(new Event('change'))
    }
    try {
      // An interrupted POST may already have taken effect. Recheck only with GET.
      const result = await service(connect).catch(error => {
        if (connect === undefined) throw error
        return service()
      })
      if (version !== sequence) return
      if (typeof result.connected !== 'boolean') throw Error()
      const wasLive = mode === 'live'
      notice = ''
      if (result.pendingDisconnect) mode = 'revoking'
      else if (result.connected) {
        mode = 'live'
        if (ordinary) rememberOrdinary(false)
        if (connect === false) notice = '未能切回普通模式，请重试或在 Orca 撤销。'
      } else {
        mode = 'ordinary'
        if (wasLive || connect !== undefined) rememberOrdinary(true)
        if (connect === true) notice = '实时连接失败，已使用普通模式。'
        else if (wasLive && connect === undefined) notice = '实时连接已失效，已恢复普通模式。'
      }
    } catch {
      if (version === sequence) mode = 'unknown'
    } finally {
      if (version === sequence) {
        busy = ''
        changes.dispatchEvent(new Event('change'))
      }
    }
  }

  function refreshLive() {
    if (pairing) return pairing
    return checking ??= update().finally(() => { checking = undefined })
  }

  function setLive(connect: boolean) {
    return pairing ??= update(connect).finally(() => { pairing = undefined })
  }

  type Intent = 'manual' | 'select' | 'ask'
  function confirmation(root: HTMLElement, intent: Intent) {
    const dialog = document.createElement('dialog')
    dialog.className = 'rt-live-confirm'
    dialog.setAttribute('aria-labelledby', `rt-live-${kind}-title`)
    dialog.setAttribute('aria-describedby', `rt-live-${kind}-mode rt-live-${kind}-access rt-live-${kind}-expiry`)
    dialog.innerHTML = `
      <h2 id="rt-live-${kind}-title">连接${labelText}</h2>
      <p id="rt-live-${kind}-mode">连接后可逐步显示${kind === 'ask' ? '回答' : '译文'}。点击${kind === 'ask' ? '问答气泡' : '翻译栏'}或「设置 → Read」中的插头可随时切换。蓝色插头表示已连接。</p>
      <p id="rt-live-${kind}-access">YY 将在 Orca 创建独立的本机运行时配对。该权限包括<strong>在本机运行命令</strong>。YY 仅用它订阅${bot}的${labelText}。</p>
      <p id="rt-live-${kind}-expiry">本次 YY 运行期间，所有论文共用这条连接。切回普通模式会撤销配对。新配对可能替换尚未使用的链接。</p>
      <footer><button type="button" autofocus>${intent === 'select' ? '使用普通模式' : '取消'}</button>
        ${intent === 'ask' ? '<button type="button">普通提问</button>' : ''}
        <button type="button">${intent === 'ask' ? '连接并发送' : '确认连接'}</button></footer>`
    const buttons = dialog.querySelectorAll('button')
    function chooseOrdinary() {
      // The browser queues 'close'. The reader can collapse the bubble or
      // reload the paper before that event, so remember this click immediately.
      if (!root.hidden && root.isConnected && mode === 'ordinary') rememberOrdinary(true)
      dialog.close('ordinary')
    }
    buttons[0].onclick = intent === 'select' ? chooseOrdinary : () => dialog.close()
    if (intent === 'ask') buttons[1].onclick = chooseOrdinary
    buttons[buttons.length - 1].onclick = () => dialog.close('connect')
    const result = new Promise<boolean>(resolve => {
      dialog.onclose = () => {
        dialog.remove()
        if (root.hidden || !root.isConnected || mode !== 'ordinary') return resolve(false)
        if (dialog.returnValue === 'connect') {
          // Only a click on a labelled connect button can create a runtime pairing.
          void setLive(true).then(() => resolve(true))
        } else {
          if (intent === 'select' && dialog.returnValue !== 'ordinary') rememberOrdinary(true)
          resolve(dialog.returnValue === 'ordinary')
        }
      }
    })
    const host = root.closest('.yy-shell') ?? root.closest('dialog') ?? document.body
    host.append(dialog)
    dialog.showModal()
    return { dialog, result }
  }

  function createLiveControls(root: HTMLElement, signal: AbortSignal) {
    const plug = document.createElement('button')
    plug.className = 'rt-plug'
    plug.type = 'button'
    root.append(plug)
    const feedback = document.createElement('div')
    feedback.className = 'rt-live-feedback'
    feedback.setAttribute('role', 'status')
    feedback.hidden = true
    let dialog: HTMLDialogElement | undefined
    let generation = 0
    let choice: Promise<boolean> | undefined
    let opening: Promise<boolean> | undefined

    function prompt(intent: Intent) {
      if (choice) return choice
      const request = confirmation(root, intent)
      dialog = request.dialog
      choice = request.result.finally(() => {
        if (dialog === request.dialog) dialog = choice = undefined
      })
      return choice
    }

    async function offer(intent: Exclude<Intent, 'manual'>) {
      const version = generation
      if (choice) return choice
      await refreshLive()
      if (signal.aborted || root.hidden || version !== generation || document.hidden) return false
      if (ordinary || mode !== 'ordinary') return true
      if (!root.closest('.read-paper')?.getClientRects().length) return false
      return choice ?? prompt(intent)
    }

    function render() {
      if (root.hidden || mode !== 'ordinary' || busy) dialog?.close()
      if (root.hidden) {
        feedback.hidden = true
        return
      }
      const active = mode === 'live'
      const warning = mode === 'unknown' || mode === 'revoking'
      const action = busy || {
        checking: '正在检查实时连接…',
        unknown: '重新检查',
        ordinary: '连接' + labelText,
        live: '断开' + labelText,
        revoking: '重试撤销',
      }[mode]
      const hint = mode === 'unknown' ? '无法确认实时连接状态，仍可普通' + (kind === 'ask' ? '提问' : '翻译') + '。点击警告图标重新检查。'
        : mode === 'revoking' ? '连接已失效，已恢复普通模式。点击警告图标重试撤销，或在 Orca 手动撤销。'
        : notice
      feedback.textContent = hint
      feedback.hidden = !!busy || !hint
      plug.disabled = !!busy || mode === 'checking'
      plug.setAttribute('aria-label', action)
      plug.setAttribute('aria-pressed', String(active))
      if (mode === 'ordinary' && !busy) plug.setAttribute('aria-haspopup', 'dialog')
      else plug.removeAttribute('aria-haspopup')
      plug.title = busy || (active ? labelText + '已连接，点击断开所有论文的' + labelText
        : mode === 'ordinary' ? action + '，' + (kind === 'ask' ? '回答' : '译文') + '可能整段显示'
        : action)
      plug.classList.toggle('rt-warning', warning && !busy)
      const glyph = plug.disabled ? LoaderCircle : warning ? CircleAlert : active ? PlugZap : Plug
      plug.replaceChildren(createElement(glyph, { width: 17, height: 17, 'stroke-width': 1.7, 'aria-hidden': 'true' }))
    }
    plug.onclick = () => {
      if (busy || root.hidden) return
      if (mode === 'ordinary') void prompt('manual')
      else if (mode === 'live' || mode === 'revoking') void setLive(false)
      else if (mode === 'unknown') void refreshLive()
    }
    changes.addEventListener('change', render, { signal })
    signal.addEventListener('abort', () => dialog?.close(), { once: true })
    function checkWhenVisible() {
      if (!document.hidden && !root.hidden && root.getClientRects().length) void refreshLive()
    }
    document.addEventListener('visibilitychange', checkWhenVisible, { signal })
    window.addEventListener('focus', checkWhenVisible, { signal })
    return {
      feedback,
      show(visible: boolean, selected = false) {
        generation++
        root.hidden = !visible
        render()
        opening = visible && kind === 'ask' && selected ? offer('select') : undefined
        if (visible && !opening) void refreshLive()
      },
      // Reading a saved answer or finishing Bot setup must never prompt
      // for pairing until the user actually asks a new question.
      async beforeQuestion() {
        if (opening) await opening
        if (choice) await choice
        if (pairing) await pairing
        if (ordinary || mode === 'live') return true
        return offer('ask')
      },
      async ready() {
        if (opening) await opening
        if (choice) await choice
        if (pairing) await pairing
      },
    }
  }

  return { refreshLive, createLiveControls }
}

export const { refreshLive, createLiveControls } = channel('translate', api.orcaLive)
export const liveQuestions = channel('ask', connect => request<{ connected: boolean; pendingDisconnect?: boolean }>(
  '/xiaoshi/live', undefined, connect === undefined ? undefined : { connect },
))
