import { Check, ChevronDown, Copy, Eraser, Search, createElement } from 'lucide'
import { highlightColors, type HighlightColor } from './annotation-store'
import type { QuestionThread } from './question-thread'
import './highlights.css'

const colors = Object.keys(highlightColors) as HighlightColor[]
const preference = 'yy.read.highlightColor'
let recent: HighlightColor = 'yellow'
export function defaultColor() {
  try {
    const saved = localStorage.getItem(preference)
    if (saved && Object.hasOwn(highlightColors, saved)) return saved as HighlightColor
  } catch { /* Use the current page's preference. */ }
  return recent
}

export function rememberColor(color: HighlightColor) {
  recent = color
  try { localStorage.setItem(preference, color) } catch { /* Browser storage is optional. */ }
}

function control(title: string, shape?: typeof Copy) {
  const button = document.createElement('button')
  button.type = 'button'
  button.title = title
  button.setAttribute('aria-label', title)
  if (shape) button.append(createElement(shape, { 'aria-hidden': 'true' }))
  return button
}

// All three places use the same names and order. Store only the palette
// identifier, so a saved annotation can never inject a CSS declaration.
export function palette(box: HTMLElement, prefix: string, choose: (color: HighlightColor) => void) {
  box.classList.add('rh-colors')
  const buttons = colors.map(color => {
    const button = control(prefix + highlightColors[color])
    button.dataset.color = color
    button.onclick = () => choose(color)
    box.append(button)
    return button
  })
  return (active?: HighlightColor) => {
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.color === active))
  }
}

export function highlightManager(
  root: HTMLElement, threads: Map<string, QuestionThread>, jump: (thread: QuestionThread) => void,
  save: (thread: QuestionThread, color?: HighlightColor) => Promise<void>, notify: (message: string) => void,
) {
  root.innerHTML = `
    <div class="rh-search"><input aria-label="搜索高亮原文" type="search" placeholder="搜索高亮原文" maxlength="300" autocomplete="off"></div>
    <div class="rh-filters" role="group" aria-label="按高亮颜色筛选">
      <button type="button" aria-label="全部颜色">全部</button>
      <div></div>
    </div>
    <div class="rh-count" role="status"></div>
    <ol aria-label="高亮记录"></ol>`
  const search = root.querySelector('input')!
  const list = root.querySelector('ol')!
  const count = root.querySelector<HTMLElement>('.rh-count')!
  const all = root.querySelector('button')!
  search.before(createElement(Search, { 'aria-hidden': 'true' }))
  let filter: HighlightColor | undefined
  const markFilter = palette(root.querySelector('.rh-filters > div')!, '筛选', color => {
    filter = filter === color ? undefined : color
    refresh()
  })
  all.onclick = () => { filter = undefined; refresh() }
  search.oninput = refresh
  search.onkeydown = event => {
    if (event.key === 'Escape' && search.value) {
      event.preventDefault()
      event.stopPropagation()
      search.value = ''
      refresh()
    }
  }

  function row(thread: QuestionThread) {
    const { group } = thread
    const first = group.rects[0].page, last = group.rects.at(-1)!.page
    const label = '第 ' + first + (last === first ? '' : '–' + last) + ' 页'
    const color = group.color ?? 'yellow'
    const entry = document.createElement('li')
    entry.dataset.color = color
    const locate = control('定位到' + label + '的高亮')
    locate.className = 'rh-passage'
    locate.textContent = group.text
    locate.setAttribute('aria-label', locate.title + '，' + group.text.slice(0, 80))
    locate.title = group.text
    locate.onclick = () => jump(thread)
    const tools = document.createElement('div')
    tools.className = 'rh-actions'
    const change = control('更改高亮颜色，当前为' + highlightColors[color])
    change.className = 'rh-edit'
    change.textContent = label
    change.append(createElement(ChevronDown, { 'aria-hidden': 'true' }))
    const copy = control('复制高亮原文', Copy)
    const remove = control('移除此处高亮', Eraser)
    const editor = document.createElement('div')
    editor.hidden = true
    editor.setAttribute('role', 'group')
    editor.setAttribute('aria-label', '更改高亮颜色')
    palette(editor, '改为', next => {
      if (color === next) toggle(false)
      else void save(thread, next)
    })(color)
    function toggle(show: boolean) {
      editor.hidden = !show
      change.setAttribute('aria-expanded', String(show))
    }
    toggle(false)
    change.disabled = remove.disabled = thread.busy
    change.onclick = () => toggle(editor.hidden)
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(group.text)
        copy.replaceChildren(createElement(Check, { 'aria-hidden': 'true' }))
        window.setTimeout(() => copy.replaceChildren(createElement(Copy, { 'aria-hidden': 'true' })), 1200)
      } catch { notify('复制失败，请回到原文手动复制。') }
    }
    remove.onclick = () => { void save(thread) }
    tools.append(change, copy, remove)
    entry.append(tools, editor, locate)
    return entry
  }

  function refresh() {
    if (root.hidden) return
    markFilter(filter)
    all.setAttribute('aria-pressed', String(!filter))
    const query = search.value.trim().toLocaleLowerCase()
    const records = [...threads.values()].filter(thread => thread.group.highlighted)
    const shown = records.filter(({ group }) => (!filter || (group.color ?? 'yellow') === filter) &&
      (!query || group.text.toLocaleLowerCase().includes(query)))
    shown.sort((a, b) => {
      const p = a.group.rects[0], q = b.group.rects[0]
      return p.page - q.page || p.y - q.y || p.x - q.x
    })
    count.textContent = !records.length ? '选中 PDF 文字，点击「高亮」即可收藏选段。'
      : !shown.length ? '没有匹配的高亮，试试其他颜色或关键词。'
      : (filter || query ? shown.length + ' / ' : '') + records.length + ' 处高亮'
    list.replaceChildren(...shown.map(row))
  }
  return { refresh }
}
