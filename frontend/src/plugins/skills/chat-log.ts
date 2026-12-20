import { Bot, Check, Copy, GitBranch, GitFork, Globe, Reply, RotateCcw, Wrench } from 'lucide'
import { answerContent } from '../../shared/answer-markdown'
import { icon, tool } from '../../shared/bot-tools'
import { imageStrip, type ChatImage } from '../../shared/agent-composer'
import { box, el, link } from './ui'
import { repoLink } from './api'
import type { Activity, Message } from './chat-bot'

export function repositories(text: string) {
  const ids = new Set<string>()
  for (const m of text.matchAll(/https:\/\/github\.com\/([a-z0-9-]{1,39}\/[\w.-]{1,100})(?=[/?#\s)\]"'，。；、]|$)/ig)) {
    const id = m[1].replace(/\.git$/i, '')
    if (!id.endsWith('/..') && !id.endsWith('/.')) ids.add(id)
    if (ids.size >= 12) break
  }
  return [...ids]
}

type Actions = {
  info(text: string): void
  quote(text: string): void
  fork(op: 'branch' | 'rewind', index: number, draft?: string): void
  find(repo: string): void
}

export function chatLog(actions: Actions) {
  const root = box('yn-log')
  root.setAttribute('role','log')
  root.setAttribute('aria-label','小技对话')
  function repositoryLink(target: string, title: string) {
    const [repo] = repositories(target)
    if (!repo || !target.startsWith('https://github.com/' + repo)) return
    const button = tool('查看 ' + repo, GitFork)
    button.className = 'yn-link'
    button.replaceChildren(title || repo)
    button.onclick = () => actions.find(repo)
    return button
  }
  function row(message: Message, images?: ChatImage[], streaming = false) {
    const answer = message.role === 'assistant'
    const wrap = box(answer ? 'yn-assistant' : 'yn-user')
    if (answer) wrap.append(box('yn-speaker', icon(Bot, 18), '小技'))
    if (images?.length) wrap.append(imageStrip(images))
    else if (message.images) wrap.append(box('ys-caption', '图片 × ' + message.images))
    if (message.file) wrap.append(box('ys-caption', message.file))
    if (message.steer) wrap.append(box('ys-caption', '已补充到当前任务'))
    const content = box('yn-text')
    const events = box('ys-events')
    const details = new Map<number, HTMLDetailsElement>()
    function activity(item: Activity) {
      const summary = el('summary')
      const mark = item.label.includes('GitHub') ? GitFork : item.label.includes('联网') ? Globe : Wrench
      summary.append(icon(mark, 15), item.label, el('small','', item.status))
      let line = details.get(item.id)
      if (!line) {
        line = el('details')
        events.append(line)
        details.set(item.id, line)
      }
      line.replaceChildren(summary)
      for (const ref of item.links) line.append(link(ref, repoLink(ref)))
      if (!item.links.length) line.append(el('small','','仅显示工具状态，原始参数与返回内容保留在 Orca。'))
      wrap.hidden = false
    }
    const copy = tool('复制消息', Copy)
    const reply = tool('引用回复', Reply)
    const fork = answer ? tool('创建分支', GitBranch) : tool('回溯到此处', RotateCcw)
    const time = el('time')
    const stamp = (timestamp: number) => {
      time.textContent = new Date(timestamp).toLocaleTimeString('zh-CN', {hour:'2-digit',minute:'2-digit'})
      time.title = new Date(timestamp).toLocaleString('zh-CN')
    }
    stamp(message.timestamp)
    const meta = box('yn-meta',copy, reply, fork, time)
    wrap.append(events, content, meta)
    root.append(wrap)
    function render(value: string, partial: boolean, failed = false) {
      message.text = value
      meta.hidden = partial
      wrap.hidden = !value && !details.size
      fork.hidden = failed
      if (answer && !partial && !failed) {
        try { content.replaceChildren(answerContent(value, repositoryLink)) }
        catch { content.textContent = value }
      } else content.textContent = value
    }
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(message.text)
        copy.replaceChildren(icon(Check, 14))
        setTimeout(() => copy.replaceChildren(icon(Copy,14)), 1200)
      } catch { actions.info('复制失败，请手动选择消息复制。') }
    }
    reply.onclick = () => actions.quote(message.text)
    // A Steer may have inserted a user message before the live response.
    fork.onclick = () => actions.fork(answer ? 'branch' : 'rewind',
      Array.from(root.children).indexOf(wrap), answer ? undefined : message.text)
    message.tools?.forEach(activity)
    render(message.text, streaming, message.failed)
    return {
      activity,
      append(text: string) { render(message.text + text, true) },
      finish(text: string, failed = false) { stamp(Date.now()); render(text, false, failed) },
    }
  }
  return { root, row }
}
