import { Check, ChevronRight, CircleAlert, FileText, Pencil, Plug, Search, Terminal, Wrench } from 'lucide'
import { button, div, el, icon } from './ui'
import type { WriterTool } from './writer-stream'
import './writer-feedback.css'

export function spinner() {
  const spin = el('span', 'wa-spinner')
  spin.setAttribute('aria-hidden', 'true')
  return spin
}

function toolRow(name: string) {
  const row = el('details', 'wa-tool')
  const header = el('summary')
  const shape = /shell|command|terminal/i.test(name) ? Terminal
    : /patch|edit|write/i.test(name) ? Pencil : /search|grep|find/i.test(name) ? Search
    : /read|file/i.test(name) ? FileText : Wrench
  const brief = el('span', 'wa-tool-brief')
  const excerpt = el('span', 'wa-tool-excerpt')
  const status = el('span', 'wa-tool-status')
  const input = el('pre'), output = el('pre')
  const result = div('wa-tool-data', el('strong', '', '返回结果'), output)
  const args = div('wa-tool-data', el('strong', '', '调用参数'), input)
  header.append(icon(shape, 15), el('span', 'wa-tool-name', name), brief, status, icon(ChevronRight, 14), excerpt)
  row.append(header, args, result)

  function update(tool: WriterTool) {
    if (tool.input) input.textContent = tool.input
    const running = tool.state === 'running', error = tool.state === 'error'
    if (tool.output) {
      output.textContent = tool.output
      excerpt.textContent = tool.output.trim().split('\n',1)[0].slice(0, 180)
    } else if (!running && !output.textContent) output.textContent = '未收到可展示的返回内容。'
    args.hidden = !input.textContent
    result.hidden = !output.textContent && !!input.textContent
    brief.textContent = (input.textContent || '').trim().slice(0, 240)
    row.dataset.state = tool.state
    status.replaceChildren(running ? spinner() : icon(error ? CircleAlert : Check, 14))
    status.title = running ? '执行中' : error ? '执行失败' : '已完成'
    status.setAttribute('aria-label', status.title)
  }
  return { row, update }
}

// Progress is ephemeral. Keep it separate from the verified answer, copy and reply.
export function writerFeedback(body: HTMLElement, realtime: boolean, connect: () => Promise<void>, allowLive = true) {
  const label = el('span')
  const action = button('连接实时反馈', Plug, connect, true, 'wa-live-action')
  const hint = el('span', 'wa-plug-hint')
  const line = div('wa-working', spinner(), label, hint)
  line.setAttribute('role', 'status')
  const timeline = el('details', 'wa-tools')
  const summary = el('summary')
  const count = el('span')
  const tools = new Map<string, ReturnType<typeof toolRow>>()
  summary.append(icon(ChevronRight, 14), count)
  timeline.append(summary)
  timeline.open = true
  timeline.hidden = true
  body.before(timeline)
  body.after(line)
  let preview = ''
  let message = ''

  function state(text = '') {
    message = text
    label.textContent = text || (realtime ? '正在处理…' : '正在等待最终答复…')
    hint.hidden = !allowLive || realtime || !!text
  }
  state()
  return {
    state,
    connection(connected: boolean, pending: boolean, disabled: boolean) {
      if (!allowLive || realtime) return
      action.disabled = disabled
      if (connected) hint.replaceChildren('下一轮将显示实时反馈')
      else if (pending) hint.replaceChildren('请先撤销上次实时配对')
      else if (action.parentElement !== hint) hint.replaceChildren('点击', action, '· 下轮生效')
    },
    preview(text: string, snapshot = false) {
      if (!realtime) return
      if (message) state()
      preview = snapshot ? text : preview + text
      body.textContent = preview
    },
    tool(event: WriterTool) {
      if (!realtime) return
      if (message) state()
      let entry = tools.get(event.id)
      if (!entry) {
        entry = toolRow(event.name)
        tools.set(event.id, entry)
        timeline.append(entry.row)
        timeline.hidden = false
        count.textContent = '工具调用 · ' + tools.size
      }
      entry.update(event)
    },
    finish() {
      line.remove()
      if (!tools.size) timeline.remove()
      else {
        timeline.open = !!timeline.querySelector('.wa-tool[open]')
        for (const item of timeline.querySelectorAll<HTMLElement>('[data-state="running"] .wa-tool-status')) {
          item.replaceChildren(icon(CircleAlert, 14))
          item.title = '未收到执行结果'
          item.setAttribute('aria-label', item.title)
        }
      }
    },
  }
}
