import { ArrowUp, Check, ChevronLeft, ChevronRight, Copy, Minus, MessageCircleQuestion,
  RefreshCw, RotateCcw, Square, Trash2, X, createElement } from 'lucide'
import { questionMenu } from './question-menu'
import { questionExpansion } from './question-expand'
import { liveQuestions } from './orca-live'
import { refreshXiaoshi, type XiaoshiStatus } from './xiaoshi'
import type { QuestionAction, QuestionThread } from './question-thread'

export function questionBubble(signal: AbortSignal, dismiss: () => void, notify: (text: string) => void, sample = false) {
  const box = document.createElement('dialog')
  box.className = 'rq-popover rq-bubble'
  box.hidden = true
  box.setAttribute('aria-label', '问一问小释')
  box.innerHTML = `
    <div class="rq-card">
      <header><strong></strong><button class="rq-refresh" title="重新检测小释"></button>
        <span class="rq-live" hidden></span>
        <nav aria-label="问答翻页"><button title="上一条问答"></button><span></span><button title="下一条问答"></button></nav>
        <button title="复制回答"></button><button title="重新生成"></button><button title="删除问答"></button>
        <button class="rq-expand" hidden></button><button class="rq-close"></button>
      </header>
      <div class="rq-scroll" tabindex="0">
        <h3></h3><div class="rq-answer"></div>
        <div role="status" class="rq-message"></div>
        <div class="rq-failure" hidden>
          <div><button class="rq-recover">重新获取已有回答</button>
            <button class="rq-retry">重试</button><button class="rq-discard">取消本次提问</button>
            <button class="rq-reset">重置当前论文会话</button></div>
          <small></small>
        </div>
        <div class="rq-confirm rq-reset-confirm" role="alertdialog" aria-label="重置当前论文会话" hidden>
          <strong>重置当前论文的小释会话？</strong>
          <p>仅断开这篇论文与小释的关联，下次提问会新建会话。原 Orca 聊天、标注、问答和草稿都会保留，小译不受影响。</p>
          <footer><button>取消</button><button>确认重置</button></footer>
        </div>
      </div>
      <div class="rq-compose">
        <div class="rq-field"><textarea aria-label="向小释提问" rows="2" maxlength="5000"></textarea>
          <div><span>Enter 发送</span><button class="rq-send"></button></div>
        </div>
        <div class="rq-issue" role="status" hidden></div>
      </div>
    </div>`
  const get = <T extends HTMLElement = HTMLElement>(s: string) => box.querySelector<T>(s)!
  if (!sample) get('.rq-card').dataset.guide = 'read-question'
  const [refresh, prev, next, copy, regenerate, more, expand, close] = box.querySelectorAll<HTMLButtonElement>('header button')
  const input = get<HTMLTextAreaElement>('textarea')
  if (!sample) input.dataset.guide = 'read-question-input'
  const send = get<HTMLButtonElement>('.rq-send')
  const issue = get('.rq-issue')
  const failure = get('.rq-failure')
  const recover = get<HTMLButtonElement>('.rq-recover')
  const reset = get<HTMLButtonElement>('.rq-reset')
  const confirmation = get('.rq-reset-confirm')
  const [cancelReset, confirmReset] = confirmation.querySelectorAll('button')
  const retry = get<HTMLButtonElement>('.rq-retry')
  const discard = get<HTMLButtonElement>('.rq-discard')
  const answer = get('.rq-answer'), scroll = get('.rq-scroll')
  const expansion = questionExpansion(box, expand, scroll, signal)
  const live = sample ? null : liveQuestions.createLiveControls(get('.rq-live'), signal)
  if (live) get('.rq-compose').append(live.feedback)
  else refresh.hidden = true
  let current: QuestionThread | undefined
  let bot: XiaoshiStatus | undefined
  let version = 0
  let displayed: string | undefined
  let copyTimer = 0
  const icon = (shape: typeof Copy) => createElement(shape, { 'aria-hidden': 'true' })
  for (const button of box.querySelectorAll<HTMLButtonElement>('button[title]')) button.setAttribute('aria-label', button.title)
  prev.append(icon(ChevronLeft))
  next.append(icon(ChevronRight))
  copy.append(icon(Copy))
  regenerate.append(icon(RotateCcw))
  regenerate.title = sample ? '查看另一条示例回答' : '用原选段和本页问题重新生成，保留原回答，可能产生费用。'
  more.append(icon(Trash2))
  refresh.append(icon(RefreshCw))

  const resetMenu = questionMenu(box, more, signal, async all => {
    const thread = current
    if (!thread || thread.busy || !thread.answer) return
    try {
      await thread.remove(all)
      if (thread === current && !thread.count) dismiss()
    } catch (e) { if (!signal.aborted) notify((e as Error).message) }
  })

  function target() {
    const ready = bot?.state === 'ready'
    issue.hidden = ready
    issue.textContent = ready ? '' : bot?.hint || '请重新检测小释。'
    send.disabled = current?.pending?.controller ? false :
      !ready || !input.value.trim() || !!current?.saving || !confirmation.hidden
    retry.disabled = recover.disabled = reset.disabled = confirmReset.disabled = !ready || !!current?.busy
    discard.disabled = !!current?.busy
    regenerate.disabled = !ready || !!current?.busy
  }

  function render(partial = false) {
    const thread = current
    if (!thread) return
    const { preview, answer: page } = thread
    if (partial) {
      if (!preview) return
      const follow = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 30
      get('.rq-message').textContent = ''
      answer.textContent = preview.preview
      if (follow) scroll.scrollTop = scroll.scrollHeight
      return
    }
    resetMenu(thread.group.answers.length)
    if (!thread.count) expansion.restore()
    expand.hidden = !thread.count
    get('strong').replaceChildren(icon(MessageCircleQuestion), sample ? '小释 · 演示' : thread.count ? '小释' : '问一问小释')
    if (thread.count) close.replaceChildren(icon(Minus), '收起')
    else close.replaceChildren(icon(X))
    close.title = thread.count ? '收起' : '取消提问'
    close.setAttribute('aria-label', close.title)
    get('nav').hidden = !thread.count
    prev.disabled = !thread.page
    next.disabled = thread.page + 1 >= thread.count
    get('nav span').textContent = (thread.page + 1) + ' / ' + thread.count
    scroll.hidden = !thread.count
    copy.hidden = regenerate.hidden = more.hidden = !page
    more.disabled = thread.busy
    // A new turn may finish in the background while a previous page is open.
    // Leave that answer, its selection and its scroll position untouched.
    if (!page || displayed !== page.id) {
      const stamp = ++version
      displayed = page?.id
      get('h3').textContent = page?.question ?? preview?.question ?? ''
      answer.textContent = page?.answer ?? preview?.preview ?? ''
      answer.toggleAttribute('data-streaming', !!preview?.controller)
      scroll.scrollTop = 0
      if (page) {
        void import('../../shared/answer-markdown').then(({ answerContent }) => {
          if (stamp === version && !signal.aborted) answer.replaceChildren(answerContent(page.answer))
        }).catch(() => { /* The unformatted answer remains readable if formatting fails. */ })
      }
    }
    const waiting = preview?.recovering ? '正在获取已有回答…'
      : preview?.sourceId ? '小释正在重新生成…' : '小释正在思考…'
    confirmation.hidden = true
    failure.hidden = !preview?.error
    recover.hidden = reset.hidden = sample || !!preview?.reset
    get('.rq-failure small').textContent = sample ? '' :
      (recover.hidden ? '' : '获取已有回答不会发送新消息。') + '重试会重新提问，可能产生费用。'
    get('.rq-message').textContent = preview?.error && thread.saving ? '正在重置小释会话…'
      : preview?.error || (preview?.controller && !preview.preview ? waiting : '')
    if (input.value !== thread.draft) input.value = thread.draft
    input.placeholder = thread.count ? '继续追问…' : '针对选中的原文提问…'
    if (sample) input.placeholder = '试着提问，查看预设回答…'
    input.rows = thread.count ? 1 : 2
    const busy = !!thread.pending?.controller
    send.setAttribute('aria-label', busy ? '停止回答' : '发送问题')
    send.replaceChildren(icon(busy ? Square : ArrowUp))
    get('.rq-field span').hidden = busy || !!thread.count
    target()
  }

  let preparing = false
  async function submit(action: QuestionAction) {
    if (!current || bot?.state !== 'ready' || current.busy || preparing || !confirmation.hidden) return
    const thread = current, revision = bot.revision, draft = input.value, page = thread.page
    preparing = true
    try {
      if (action !== 'recover' && live && !await live.beforeQuestion()) return
    } finally { preparing = false }
    if (signal.aborted || document.hidden || !box.getClientRects().length ||
        current !== thread || current.page !== page || current.busy || !confirmation.hidden ||
        bot?.state !== 'ready' || bot.revision !== revision || draft !== input.value) return
    if (action === 'send') current.draft = input.value
    void current.send(action, bot.revision).then(() => {
      if (action !== 'recover' && live && !signal.aborted && current) void liveQuestions.refreshLive()
    })
  }
  input.oninput = () => {
    if (current) current.draft = input.value
    target()
  }
  input.onkeydown = e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault()
      submit('send')
    }
  }
  send.onclick = () => current?.pending?.controller ? current.stop() : submit('send')
  retry.onclick = () => submit('retry')
  recover.onclick = () => submit('recover')
  reset.onclick = () => {
    if (!current?.preview?.error || current.busy || bot?.state !== 'ready' || sample) return
    const thread = current, revision = bot.revision
    failure.hidden = true
    confirmation.hidden = false
    target()
    cancelReset.focus()
    confirmReset.onclick = () => {
      if (confirmation.hidden || current !== thread || bot?.state !== 'ready' || bot.revision !== revision) return
      void thread.resetChat(revision)
      input.focus({ preventScroll: true })
    }
  }
  cancelReset.onclick = () => {
    confirmation.hidden = true
    failure.hidden = false
    target()
    reset.focus()
  }
  regenerate.onclick = e => { if (e.detail < 2) submit('regenerate') }
  discard.onclick = () => { current?.discard(); input.focus({ preventScroll: true }) }
  refresh.onclick = async () => {
    if (sample) return
    refresh.disabled = true
    try { await refreshXiaoshi() } finally { refresh.disabled = false }
  }
  close.onclick = dismiss
  prev.onclick = () => { if (current?.page) { current.page--; render() } }
  next.onclick = () => { if (current && current.page + 1 < current.count) { current.page++; render() } }
  copy.onclick = async () => {
    if (!current?.answer) return
    try {
      await navigator.clipboard.writeText(current.answer.answer)
      copy.replaceChildren(icon(Check))
      clearTimeout(copyTimer)
      copyTimer = window.setTimeout(() => copy.replaceChildren(icon(Copy)), 1200)
    } catch { notify('复制失败，请选中回答后手动复制。') }
  }
  box.onkeydown = e => {
    const expanded = box.matches(':modal')
    if (expanded) e.stopPropagation()
    if (e.key !== 'Escape' || e.isComposing) return
    e.preventDefault()
    e.stopPropagation()
    if (!confirmation.hidden) cancelReset.click()
    else if (expanded) expansion.restore()
    else dismiss()
  }
  signal.addEventListener('abort', () => clearTimeout(copyTimer), { once: true })
  return {
    box, render,
    status(info: XiaoshiStatus) {
      if (!confirmation.hidden && bot?.revision !== info.revision) cancelReset.click()
      bot = info
      target()
    },
    open(thread: QuestionThread, preferLive = false) {
      current = thread
      box.open = true
      render()
      input.focus({ preventScroll: true })
      live?.show(true, preferLive && bot?.state === 'ready')
    },
    hide() {
      expansion.close()
      resetMenu(0)
      current = undefined
      displayed = undefined
      version++
      live?.show(false)
    },
  }
}
