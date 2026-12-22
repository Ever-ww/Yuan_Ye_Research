import { createElement, FileCode2, Languages, Quote } from 'lucide'
import { ask } from '../ui'
import { sync, type PreviewHooks } from './client'

function selected(stack: HTMLElement) {
  const selection = window.getSelection()
  if (!selection?.rangeCount || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  if (!stack.contains(range.commonAncestorContainer)) return
  const chunks: string[] = []
  let first: { page: number; x: number; y: number; rect: DOMRect } | undefined
  for (const layer of stack.querySelectorAll<HTMLElement>('.wp-text')) {
    if (!range.intersectsNode(layer)) continue
    const part = range.cloneRange()
    if (!layer.contains(part.startContainer)) part.setStart(layer, 0)
    if (!layer.contains(part.endContainer)) part.setEnd(layer, layer.childNodes.length)
    const fragment = part.cloneContents()
    fragment.querySelectorAll('br').forEach(br => br.replaceWith('\n'))
    if (!fragment.textContent?.trim()) continue
    if (!first) {
      const box = Array.from(part.getClientRects()).find(rect => rect.width > 0 && rect.height > 0)
      if (!box) continue
      const sheet = layer.parentElement!
      const rect = sheet.getBoundingClientRect()
      const scale = Number(sheet.dataset.scale)
      first = { page: Number(sheet.dataset.page),
        x: Math.max(0, (box.left + Math.min(6, box.width / 2) - rect.left) / scale),
        y: Math.max(0, (box.top + box.height / 2 - rect.top) / scale),
        rect: box }
    }
    chunks.push(fragment.textContent.trim())
  }
  const text = chunks.join('\n').replace(/(\p{L})-\n(?=\p{Ll})/gu, '$1')
    .replace(/(\p{Script=Han})\n(?=\p{Script=Han})/gu, '$1').replace(/\s+/g, ' ').trim()
  return text && first ? { ...first, text } : undefined
}

export function selectionMenu(
  root: HTMLElement, stack: HTMLElement, id: string | null, revision: () => string, hooks: PreviewHooks,
  leave: () => void, signal: AbortSignal,
) {
  const tools = document.createElement('div')
  tools.className = 'wp-quote'
  tools.hidden = true
  tools.setAttribute('role', 'group')
  tools.setAttribute('aria-label', 'PDF 选区')
  root.append(tools)
  let timer = 0
  let drag = false
  let active: ReturnType<typeof selected>
  let seq = 0

  function clear() {
    seq++
    clearTimeout(timer)
    tools.hidden = true
    active = undefined
  }

  function show() {
    clear()
    if (drag || signal.aborted || !stack.clientWidth) return
    active = selected(stack)
    if (!active) return
    const rect = active.rect, area = root.getBoundingClientRect()
    tools.hidden = false
    const x = rect.left - area.left + rect.width / 2 - tools.offsetWidth / 2
    const y = rect.top - area.top - tools.offsetHeight - 6
    tools.style.left = Math.max(4, Math.min(x, area.width - tools.offsetWidth - 4)) + 'px'
    tools.style.top = Math.max(4, Math.min(y > 40 ? y : rect.bottom - area.top + 5,
      area.height - tools.offsetHeight - 4)) + 'px'
  }

  function schedule() {
    clear()
    if (!drag) timer = window.setTimeout(show, 65)
  }

  async function useSelection(action: string) {
    if (!active) return
    const { rect, text, page, x, y } = active
    clear()
    if (action === '翻译') {
      hooks.translate(text, rect)
      return
    }
    if (text.length > 30000) {
      hooks.notify('选区过长，请选择较短的段落。')
      return
    }
    if (!id) {
      leave()
      hooks.quote({ text, page })
      return
    }
    const stamp = seq
    const rev = revision()
    try {
      const match = await sync(id, { revision: rev, page, text, x, y }, signal)
      if (signal.aborted || stamp !== seq || rev !== revision()) return
      const { path, line, column, endLine } = match
      if (action === '定位源码') {
        if (!path || !line) return hooks.notify('未定位到唯一源码，请选择更完整的句子或检查 SyncTeX 安装。')
        leave()
        hooks.source(path, line, column)
        return
      }
      if (!match.exact) {
        const hint = path && line ? '仅定位到 ' + path + ' 第 ' + line + ' 行附近。要按此位置引用吗？'
          : '无法唯一定位源码。要将选中文字仅作为参考资料引用吗？'
        if (!await ask('确认引用范围', null, hint, '引用') || signal.aborted || rev !== revision()) return
      }
      leave()
      hooks.quote({ text, page, path, line, column, endLine, revision: rev })
    } catch (error) {
      if (!signal.aborted && seq === stamp) hooks.notify((error as Error).message)
    }
  }

  for (const [name, icon] of [['引用', Quote], ['翻译', Languages], ['定位源码', FileCode2]] as const) {
    if (!id && name === '定位源码') continue
    const button = document.createElement('button')
    button.type = 'button'
    button.append(createElement(icon, { 'aria-hidden': 'true' }), name)
    button.onclick = () => { void useSelection(name) }
    tools.append(button)
  }
  // Retain the browser selection until the user picks an action. Never
  // prefetch text translations and never add a reference on selection alone.
  tools.onpointerdown = e => e.preventDefault()
  document.addEventListener('selectionchange', schedule, { signal })
  document.addEventListener('pointerdown', e => {
    if (tools.contains(e.target as Node)) return
    clear()
    drag = stack.contains(e.target as Node)
  }, { signal })
  document.addEventListener('pointerup', () => {
    if (drag) { drag = false; schedule() }
  }, { signal })
  document.addEventListener('pointercancel', () => { drag = false }, { signal })
  signal.addEventListener('abort', clear, { once: true })
  return clear
}
