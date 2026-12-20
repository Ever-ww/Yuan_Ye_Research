import { ArrowUp, Bot, Check, Copy, GitFork, History, Reply, X } from 'lucide'
import { button, div, el, icon, notify } from './ui'
import { answerContent } from '../../shared/answer-markdown'
import type { TaskChanges } from './writer-stream'
import './writer-messages.css'

export type ReplyTarget = { id: string; role: 'assistant' | 'user'; text: string }
export type Message = Partial<TaskChanges> & {
  role: ReplyTarget['role']
  text: string
  files: string[]
  id?: string
  createdAt?: string | null
  replyTo?: ReplyTarget
  recoveredText?: string
}

export function replyPreview(reply: ReplyTarget, cancel?: () => void) {
  const from = reply.role === 'user' ? '你' : '小编'
  const preview = div('wa-reply-preview', icon(Reply, 14), el('strong', '', from), el('span', '', reply.text))
  preview.title = reply.text
  if (cancel) preview.append(button('取消回复', X, cancel))
  return preview
}

function time(value: string | null | undefined) {
  if (!value) return
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return
  const node = el('time', '', date.toLocaleTimeString('zh-CN', {
    hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
  }))
  node.dateTime = value
  node.title = date.toLocaleString('zh-CN')
  return node
}

function copyButton(body: HTMLElement, name: string, raw?: string) {
  const copy = button(name, Copy, async () => {
    try {
      await navigator.clipboard.writeText(raw ?? body.textContent ?? '')
      copy.replaceChildren(icon(Check))
      copy.dataset.tip = '已复制'
      window.setTimeout(() => { copy.replaceChildren(icon(Copy)); copy.dataset.tip = name }, 1400)
    } catch { notify('未能写入剪贴板，请手动复制。') }
  })
  return copy
}

export function messageList(transcript: HTMLElement, log: HTMLElement, hooks: {
  supported: () => boolean
  main: () => string
  showBuild?: (kind: 'pdf' | 'log', revision: string) => void
  reply: (target: ReplyTarget) => void
  fork: (target: ReplyTarget) => Promise<void>
}) {
  let replyLocked = true, forkLocked = true
  // Give even the last answer enough room to reach the top, only on request.
  const space = div('wa-scroll-space')
  function top(node: HTMLElement) {
    space.remove()
    // Narrow layouts scroll the stacked project panes, not the transcript.
    const grid = transcript.closest<HTMLElement>('.ww-grid')
    const viewport = grid && getComputedStyle(grid).display === 'flex' ? grid : transcript
    const y = node.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop
    const height = viewport.clientHeight
    if (y + height > viewport.scrollHeight) {
      // Measure with a full spacer first: scrollHeight never falls below clientHeight.
      space.style.height = height + 'px'
      transcript.append(space)
      space.style.height = Math.max(0, Math.ceil(y + 2 * height - viewport.scrollHeight)) + 'px'
    }
    viewport.scrollTop = y
  }

  function buildLink(target: string, label: string, revision?: string) {
    if (!revision || !hooks.showBuild || !target || !label) return
    let path: string
    try { path = decodeURIComponent(target).replaceAll('\\','/').toLowerCase() }
    catch { return }
    if (/^(?:[a-z]{2,}:|\/\/)/.test(path) && !path.startsWith('file:///')) return
    const base = hooks.main().split('/').pop()!.toLowerCase().replace(/\.tex$/, '')
    const file = path.split('/').pop()
    const kind = file === base + '.pdf' ? 'pdf' : file === base + '.log' ? 'log' : undefined
    if (!kind) return
    return button(label, undefined, () => hooks.showBuild!(kind, revision), false, 'wa-build-link')
  }

  function tools(body: HTMLElement, role: Message['role'], meta?: Message, revision = meta?.revision) {
    const message = body.closest<HTMLElement>('.wa-message')!
    const bar = message.querySelector<HTMLElement>('.wa-message-tools')!
    // Keep the original Markdown for copy and reply. Render only confirmed answers.
    const raw = role === 'assistant' ? body.textContent || '' : undefined
    if (raw) {
      try {
        const content = answerContent(raw, (target, label) => buildLink(target, label, revision))
        const p = content instanceof DocumentFragment && content.childElementCount === 1 && content.firstElementChild
        if (!(p && p.tagName === 'P' && !p.childElementCount && p.textContent === raw)) {
          body.replaceChildren(content)
          body.classList.toggle('wa-markdown', !(content instanceof Text))
          for (const table of body.querySelectorAll('table')) {
            const container = div('wa-table')
            table.replaceWith(container)
            container.append(table)
          }
        }
      } catch { /* Keep the plain answer even if the Markdown parser fails. */ }
    }
    bar.replaceChildren(copyButton(body, '复制', raw))
    if (meta?.recoveredText) {
      const details = el('details', 'wa-recovered')
      const text = el('pre', '', meta.recoveredText)
      details.append(el('summary', '', '查看找回的原始回复'), copyButton(text, '复制原始回复'), text)
      body.after(details)
    }
    const sent = time(meta ? meta.createdAt : new Date().toISOString())
    let fork: HTMLButtonElement | undefined
    if (meta?.id && hooks.supported()) {
      const target = (): ReplyTarget => ({ id: meta.id!, role, text: raw ?? body.textContent ?? '' })
      const reply = button('回复', Reply, () => hooks.reply(target()), false, 'wa-reply')
      reply.disabled = replyLocked
      bar.append(reply)
      fork = role === 'user'
        ? button('回溯到此处', History, () => hooks.fork(target()))
        : button('创建分支', GitFork, () => hooks.fork(target()))
      fork.className = 'wa-fork'
      fork.disabled = forkLocked
    }
    if (role === 'assistant') {
      if (fork) bar.append(fork)
      bar.append(button('将此消息滚动到顶部', ArrowUp, () => top(message)))
    }
    if (sent) bar.append(sent)
    if (fork && role === 'user') bar.append(fork)
    for (const b of bar.querySelectorAll('button')) {
      b.dataset.tip = b.title
      b.removeAttribute('title')
    }
  }

  function entry(role: Message['role'], text: string, meta?: Message, reply = meta?.replyTo) {
    space.remove()
    const body = div('wa-content', text)
    const bubble = div('wa-' + role, body)
    if (reply) bubble.prepend(replyPreview(reply))
    if (role === 'assistant') bubble.prepend(div('wa-author', icon(Bot, 19), el('strong', '', '小编')))
    const bar = div('wa-message-tools')
    const message = div('wa-message', bubble, bar)
    log.append(message)
    if (meta || role === 'user') tools(body, role, meta)
    return body
  }

  function lock(reply: boolean, fork: boolean) {
    if (reply !== replyLocked) {
      replyLocked = reply
      for (const b of log.querySelectorAll<HTMLButtonElement>('.wa-reply')) b.disabled = reply
    }
    if (fork !== forkLocked) {
      forkLocked = fork
      for (const b of log.querySelectorAll<HTMLButtonElement>('.wa-fork')) b.disabled = fork
    }
  }

  return { entry, tools, lock, clear() { space.remove(); log.replaceChildren() } }
}
