import { Check, ChevronDown, Copy, Highlighter, MessageCircleQuestion, NotebookPen, RefreshCw, createElement } from 'lucide'
import type { Item } from './api'
import { annotations, drawRects, selectionId, type Anchor, type Group, type HighlightColor, type PageRect } from './annotation-store'
import { defaultColor, highlightManager, palette, rememberColor } from './highlights'
import { floatingLayout, type SheetAt } from './annotation-layout'
import { questionBubble } from './question-bubble'
import { paperNotes } from './paper-notes'
import { QuestionThread } from './question-thread'
import { openXiaoshiSetup, refreshXiaoshi, watchXiaoshi, type XiaoshiStatus } from './xiaoshi'
import './annotations.css'

function segments(rects: PageRect[]) {
  const pages = new Map<number, PageRect[]>()
  for (const r of rects) {
    if (!pages.has(r.page)) pages.set(r.page, [])
    pages.get(r.page)!.push(r)
  }
  return pages
}

export function createAnnotations(
  paper: Item, scroller: HTMLElement, stack: HTMLElement, sheetAt: SheetAt,
  notify: (message: string) => void, signal: AbortSignal, panel: HTMLElement, notePanel: HTMLElement, closePanel: () => void, clearHighlightSelection: () => void,
  sample?: ReturnType<typeof annotations>,
) {
  const stage = scroller.parentElement!
  const api = sample ?? annotations(paper.id, signal)
  const threads = new Map<string, QuestionThread>()
  const icon = (shape: typeof Copy) => createElement(shape, { 'aria-hidden': 'true' })
  const pins = document.createElement('div')
  pins.className = 'rq-pins'
  const menu = document.createElement('div')
  menu.className = 'rq-popover rq-tools'
  menu.hidden = true
  menu.setAttribute('role', 'toolbar')
  menu.setAttribute('aria-label', '选段工具')
  menu.innerHTML = `
    <button></button><button></button><button></button><button class="rq-mark"></button>
    <button class="rq-colors" aria-label="高亮颜色" title="高亮颜色" aria-expanded="false"></button>
    <div role="group" aria-label="选择高亮颜色" hidden></div>
    <span role="tooltip" hidden></span>`
  const [ask, note, copy, highlight, colors] = menu.querySelectorAll('button')
  const swatches = menu.querySelector('div')!
  ask.dataset.guide = 'read-ask'
  note.dataset.guide = 'read-note'
  colors.dataset.guide = 'read-colors'
  if (sample) menu.dataset.guide = 'read-example-tools'
  else swatches.dataset.guide = 'read-palette'
  colors.append(icon(ChevronDown))
  const markColor = palette(swatches, '高亮为', color => {
    if (current) void saveHighlight(current, color, true)
  })
  const tooltip = menu.querySelector('span')!
  const layout = floatingLayout(scroller, stack, sheetAt, pins, signal)
  const bubble = questionBubble(signal, clear, notify, !!sample)
  const notebook = paperNotes(paper, notePanel, signal, openNote, clear, draw, notify, !!sample)
  stage.append(pins, menu, bubble.box, notebook.box)
  let current: QuestionThread | undefined
  let status: XiaoshiStatus | undefined
  let generation = 0
  let creating = false
  let fromSelection = false
  let loading: Promise<void> | undefined
  let copyTimer = 0
  const manager = highlightManager(panel, threads, jump, saveHighlight, notify)

  function jump(thread: QuestionThread) {
    const sheet = sheetAt(thread.group.rects[0].page)
    const box = sheet?.querySelector<HTMLElement>('[data-highlight-id="' + CSS.escape(thread.group.id) + '"]')
    const mark = box?.querySelector('i')
    if (!box || !mark) return
    closePanel()
    scroller.focus({ preventScroll: true })
    mark.scrollIntoView({ block: 'center', inline: 'nearest' })
    box.dataset.located = ''
    window.setTimeout(() => delete box.dataset.located, 1600)
  }

  function showColors(show: boolean) {
    tooltip.hidden = true
    swatches.hidden = !show
    colors.setAttribute('aria-expanded', String(show))
  }

  function label(button: HTMLButtonElement, shape: typeof Copy, name: string, hint: string) {
    button.replaceChildren(icon(shape), name)
    button.setAttribute('aria-description', hint)
    function show() {
      tooltip.textContent = hint
      tooltip.hidden = false
      const left = menu.offsetLeft + button.offsetLeft + (button.offsetWidth - tooltip.offsetWidth) / 2
      tooltip.style.left = Math.max(6, Math.min(left, stage.clientWidth - tooltip.offsetWidth - 6)) - menu.offsetLeft + 'px'
    }
    button.onmouseenter = show
    button.onfocus = () => { if (button.matches(':focus-visible')) show() }
    button.onmouseleave = button.onblur = () => { tooltip.hidden = true }
  }

  function buttons() {
    const marked = current?.group.highlighted
    const action = status?.state
    ask.disabled = !status || creating
    if (action === 'ready') label(ask, MessageCircleQuestion, '问一问小释', '请小释解释选中的原文，或继续追问。')
    else if (action === 'missing') label(ask, MessageCircleQuestion, '创建小释', '创建后，可针对选中的原文提问、追问。')
    else label(ask, RefreshCw, !status ? '检测小释…' : '重新检测小释', status?.hint || '正在检查 Orca…')
    label(note, NotebookPen, '记笔记', sample ? '练习笔记仅在示例标签内保存' : '为选段添加笔记，保存到 Note')
    label(copy, Copy, '复制', '复制选中的原文')
    label(highlight, Highlighter, marked ? '取消高亮' : '高亮', marked ? '移除此处高亮' : '将选段高亮保存在本机')
    const color = marked ? current!.group.color ?? 'yellow' : defaultColor()
    highlight.dataset.color = colors.dataset.color = color
    markColor(color)
    highlight.disabled = colors.disabled = !!current?.busy
  }

  function draw() {
    layout.clearPins()
    stack.querySelectorAll('.yy-pdf-highlight,.yy-pdf-question,.yy-pdf-note').forEach(n => n.remove())
    for (const thread of threads.values()) {
      const { group } = thread
      if (group.highlighted || thread.count) {
        for (const [page, rects] of segments(group.rects)) {
          const sheet = sheetAt(page)
          if (!sheet) continue
          const first = drawRects(sheet, rects, group.highlighted ? 'yy-pdf-highlight' : 'yy-pdf-question')
          if (group.highlighted && first?.parentElement) {
            first.parentElement.dataset.highlightId = group.id
            first.parentElement.dataset.color = group.color ?? 'yellow'
          }
        }
      }
      if (!thread.count || (current === thread && !bubble.box.hidden)) continue
      const pin = document.createElement('button')
      pin.className = 'rq-pin'
      pin.type = 'button'
      pin.append(icon(MessageCircleQuestion), String(thread.count))
      pin.setAttribute('aria-label', '展开小释问答，共 ' + thread.count + ' 条')
      pin.title = group.text.slice(0, 80)
      pin.onclick = () => open(thread)
      layout.pin(pin, group.rects)
    }
    for (const anchor of notebook.anchors()) {
      for (const [page, rects] of segments(anchor.rects)) {
        const sheet = sheetAt(page)
        if (!sheet) continue
        const mark = drawRects(sheet, rects, 'yy-pdf-note')?.parentElement
        if (mark) {
          mark.dataset.noteId = anchor.id
          mark.toggleAttribute('data-current', notebook.active(anchor.id))
        }
      }
      if (!notebook.active(anchor.id)) layout.pin(notebook.pin(anchor), anchor.rects)
    }
    manager.refresh()
  }

  function update(thread: QuestionThread, partial = false) {
    if (signal.aborted) return
    if (thread === current) {
      if (!bubble.box.hidden) bubble.render(partial)
      else if (!partial) buttons()
    }
    if (!partial) draw()
  }
  function remember(group: Group) {
    const thread = new QuestionThread(group, api, signal, update)
    threads.set(group.id, thread)
    return thread
  }
  function start() {
    void notebook.load()
    function statusChanged(s: XiaoshiStatus) {
      status = s
      bubble.status(s)
      buttons()
    }
    if (sample) statusChanged({state:'ready', agent:'', model:'', revision:'demo', hint:''})
    else watchXiaoshi(signal, statusChanged)
    loading = api.load().then(groups => {
      if (signal.aborted) return
      for (const group of groups) remember(group)
      draw()
    }).catch(() => { if (!signal.aborted) notify('无法读取已有标注，请检查 Read 服务。') })
  }

  function clear() {
    generation++
    fromSelection = false
    const old = current
    current = undefined
    layout.hide()
    bubble.hide()
    const wasNote = notebook.hide()
    tooltip.hidden = true
    stack.querySelectorAll('.yy-pdf-selection').forEach(mark => mark.remove())
    if (old) releaseTemporary(old)
    if (old?.count || wasNote) draw()
  }

  function releaseTemporary(thread: QuestionThread) {
    if (!thread.count && !thread.group.highlighted && !thread.busy) threads.delete(thread.group.id)
  }

  function open(thread: QuestionThread, preferLive = false) {
    if (current !== thread) clear()
    fromSelection = false
    current = thread
    tooltip.hidden = true
    layout.show(bubble.box, thread.group, true)
    bubble.open(thread, preferLive)
    draw()
  }

  function tools(thread: QuestionThread, announce = true) {
    current = thread
    buttons()
    showColors(false)
    layout.show(menu, thread.group, false)
    if (announce) menu.dispatchEvent(new CustomEvent(sample ? 'read:example-selected' : 'read:selected', {bubbles:true}))
  }
  function openNote(anchor: Anchor, locate = false) {
    clear()
    closePanel()
    notebook.open(anchor)
    draw()
    if (locate) {
      const sheet = sheetAt(anchor.rects[0].page)
      sheet?.querySelector('[data-note-id="' + CSS.escape(anchor.id) + '"] i')?.scrollIntoView({ block: 'center', inline: 'nearest' })
    }
    layout.show(notebook.box, anchor, true)
    notebook.focus()
  }
  function select(text: string, rects: PageRect[], offset: number,
    example?: { turn: AbortSignal; draft?: string; save: boolean }) {
    if (!rects.length) return
    fromSelection = !example
    const token = ++generation
    if (current || !notebook.box.hidden) {
      if (current) releaseTemporary(current)
      notebook.hide()
      bubble.hide()
      layout.hide()
      current = undefined
      draw()
    }
    return Promise.all([selectionId(rects[0].page, offset, text), loading]).then(([id]) => {
      if (signal.aborted || token !== generation || example?.turn.aborted) return
      if (sample && example?.draft) {
        openNote({ id, rects, text })
        return notebook.practice(example.draft, example.save)
      }
      tools(threads.get(id) ?? remember({ id, rects, text, highlighted: false, color: 'yellow', answers: [] }), !example)
    }).catch(error => {
      if (example) throw error
      if (!signal.aborted) notify('选段定位失败，请重新选择。')
    })
  }

  // Moving focus into the Bot dialog or a question deliberately releases the
  // browser selection. Existing highlight menus also work without any Range.
  function cancelSelection() {
    if (fromSelection && !creating && !menu.contains(document.activeElement)) clear()
  }
  menu.onpointerdown = e => e.preventDefault()
  note.onclick = () => {
    if (!current) return
    openNote(current.group)
    if (sample) notebook.box.dispatchEvent(new CustomEvent('read:example-note', { bubbles: true }))
  }
  ask.onclick = async () => {
    const thread = current
    if (!thread || creating) return
    if (status?.state === 'missing') {
      creating = true
      // Moving focus to the creation form can release the browser Range.
      // Keep the saved rectangles and the selected passage until the user returns.
      fromSelection = false
      ask.disabled = true
      tooltip.hidden = true
      try {
        if (await openXiaoshiSetup(stage, signal) && !signal.aborted && current === thread) open(thread)
      } catch { if (!signal.aborted) notify('无法打开创建窗口，请刷新工作台。') }
      finally { creating = false; buttons() }
    } else if (status?.state === 'ready') open(thread, true)
    else {
      ask.disabled = true
      const info = await refreshXiaoshi()
      if (signal.aborted) return
      buttons()
      if (info.state === 'unavailable') notify(info.hint)
    }
  }
  copy.onclick = async () => {
    if (!current) return
    try {
      await navigator.clipboard.writeText(current.group.text)
      copy.replaceChildren(icon(Check), '已复制')
      clearTimeout(copyTimer)
      copyTimer = window.setTimeout(buttons, 1100)
    } catch { notify('复制失败，请用 Ctrl+C 复制。') }
  }
  colors.onclick = () => showColors(swatches.hidden)
  highlight.onclick = () => {
    if (current) void saveHighlight(current, current.group.highlighted ? undefined : defaultColor(), true)
  }
  async function saveHighlight(thread: QuestionThread, color?: HighlightColor, fromToolbar = false) {
    if (thread.busy) return
    if (fromToolbar) highlight.disabled = colors.disabled = true
    try {
      await thread.highlight(color)
      if (signal.aborted) return
      if (fromToolbar && color && !sample) rememberColor(color)
      if (fromToolbar && current === thread) {
        clear()
        clearHighlightSelection()
      } else if (current !== thread) releaseTemporary(thread)
    } catch (e) { if (!signal.aborted) notify((e as Error).message) }
  }

  // Hit-test existing highlights without putting a click target over PDF.js text.
  stack.addEventListener('click', event => {
    if (window.getSelection()?.toString() || event.detail > 1) return
    const paper = (event.target as HTMLElement).closest<HTMLElement>('.yy-pdf-page')
    if (!paper) return
    const box = paper.getBoundingClientRect()
    const x = (event.clientX - box.left) / box.width, y = (event.clientY - box.top) / box.height
    for (const thread of threads.values()) {
      if (thread.group.highlighted && thread.group.rects.some(r => r.page === Number(paper.dataset.pageNumber)
        && x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h)) return tools(thread)
    }
  }, { signal })
  document.addEventListener('pointerdown', e => {
    if ((!current && notebook.box.hidden) || creating || !scroller.clientWidth) return
    const target = e.target as HTMLElement
    if (target.closest('dialog,.rq-popover,.rq-pin,.yy-tour-card') || stack.contains(target)) return
    if (stage.contains(target) || !menu.hidden) clear()
  }, { signal })
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || menu.hidden || !scroller.clientWidth || creating) return
    if (swatches.hidden) clear()
    else showColors(false)
  }, { signal })
  signal.addEventListener('abort', () => clearTimeout(copyTimer), { once: true })
  return { start, clear, select, cancelSelection, showHighlights: manager.refresh, showNotes: notebook.load }
}
