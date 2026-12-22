import { Bot, PanelLeftClose, PanelLeftOpen } from 'lucide'
import { changeLayout, layout as preference, watchLayout } from './layout'

import { icon, tool } from '../../shared/bot-tools'
export { icon, tool }

export function splitNote(container: HTMLElement) {
  const layout = document.createElement('div')
  layout.className = 'yn-layout'
  const chat = document.createElement('aside')
  chat.className = 'yn-chat'
  chat.setAttribute('aria-label', '小记')
  const pane = document.createElement('div')
  pane.className = 'yn-notebook'
  pane.dataset.guide = 'note-notebook'
  const separator = document.createElement('div')
  separator.className = 'yn-split'
  separator.tabIndex = 0
  separator.setAttribute('role', 'separator')
  separator.setAttribute('aria-label', '调整小记宽度')
  separator.setAttribute('aria-orientation', 'vertical')
  separator.title = '拖动调整小记宽度，双击恢复默认'
  const close = tool('收起小记', PanelLeftClose)
  close.dataset.guide = 'note-collapse'
  const open = tool('展开小记', PanelLeftOpen)
  open.dataset.guide = 'note-expand'
  open.className = 'yn-expand'
  open.append(icon(Bot, 19), '小记')
  layout.append(open, chat, separator, pane)
  container.append(layout)

  const params = new URLSearchParams(location.search)
  if (params.get('plugin') === 'note' && params.get('panel') === 'xiaoji') {
    changeLayout({ collapsed: false })
    params.delete('panel')
    history.replaceState(history.state, '', location.pathname + '?' + params + location.hash)
  }
  let width = preference.width

  const min = 296
  let size = 0, max = 0
  function render() {
    const available = layout.clientWidth
    if (!available) return
    const narrow = available < 720
    max = Math.max(min, Math.min(940, available - 406))
    const ideal = Math.min(480, available * .34, Math.max(min, available - 780))
    size = Math.round(Math.min(max, Math.max(min, width || ideal)))
    layout.style.setProperty('--yn-width', size + 'px')
    layout.classList.toggle('yn-narrow', narrow)
    chat.hidden = preference.collapsed ?? narrow
    separator.hidden = chat.hidden || narrow
    open.hidden = !chat.hidden
    separator.setAttribute('aria-valuemin', String(min))
    separator.setAttribute('aria-valuemax', String(max))
    separator.setAttribute('aria-valuenow', String(size))
    separator.setAttribute('aria-valuetext', size + ' 像素')
  }
  const unwatch = watchLayout(() => { width = preference.width; render() })
  function save() { changeLayout({ width }) }
  function toggle(value: boolean) {
    changeLayout({ collapsed: value })
    ;(value ? open : close).focus({ preventScroll: true })
  }
  close.onclick = () => toggle(true)
  open.onclick = () => {
    toggle(false)
    chat.dataset.guide = 'note-chat-opened'
  }
  const resize = new ResizeObserver(render)
  resize.observe(layout)
  render()

  let offset = 0
  separator.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    offset = event.clientX - size
    separator.setPointerCapture(event.pointerId)
    layout.classList.add('yn-sizing')
  }
  separator.onpointermove = event => {
    if (!separator.hasPointerCapture(event.pointerId)) return
    width = Math.min(max, Math.max(min, event.clientX - offset))
    render()
  }
  separator.onlostpointercapture = () => {
    layout.classList.remove('yn-sizing')
    save()
  }
  separator.ondblclick = () => { width = 0; render(); save() }
  separator.onkeydown = event => {
    if (event.key === 'Enter') return toggle(true)
    const next: Record<string, number> = { ArrowLeft: size - 24, ArrowRight: size + 24, Home: min, End: max }
    if (!Object.hasOwn(next, event.key)) return
    event.preventDefault()
    width = Math.max(min, Math.min(max, next[event.key]))
    render()
    save()
  }
  return {
    chat, close, pane,
    revealNotebook() {
      if (layout.classList.contains('yn-narrow') && !chat.hidden) toggle(true)
    },
    activity(busy: boolean, waiting: boolean) {
      open.classList.toggle('yn-busy', busy)
      open.classList.toggle('yn-waiting', waiting)
      open.title = waiting ? '展开小记，处理待确认事项' : busy ? '展开小记，查看运行进度' : '展开小记'
    },
    dispose: () => { unwatch(); resize.disconnect(); layout.remove() },
  }
}
