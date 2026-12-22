import { Check, Minus, NotebookPen, Pencil, RefreshCw, Trash2, createElement } from 'lucide'
import { isPluginEnabled } from '../contract'
import { anchorOf, type Anchor, type PageRect } from './annotation-store'
import type { Item } from './api'
import { confirmNoteDelete, NoteChanged } from './note-delete'
import './paper-notes.css'

type SavedNote = { id: string; text: string; quote: string; page: number; rects: PageRect[]; createdAt: string }
type Draft = { anchor: Anchor; text: string; previousText?: string; error?: string; saving?: boolean }
const icon = (shape: typeof Check) => createElement(shape, { 'aria-hidden': 'true' })
const unavailable = '请在插件管理中启用并启动 Note，然后重试。'

function validNote(note: SavedNote) {
  return typeof note?.id === 'string' && typeof note.text === 'string' && typeof note.quote === 'string'
    && Array.isArray(note.rects) && note.rects.length > 0 && note.rects.length <= 512
    && note.rects.every(r => r && Number.isInteger(r.page) && r.page > 0 &&
      [r.x, r.y, r.w, r.h].every(n => Number.isFinite(n) && n >= 0 && n <= 1))
}

async function request(path: string, signal: AbortSignal, body?: object, method: 'POST' | 'DELETE' = 'POST') {
  if (!isPluginEnabled('note')) throw new Error(unavailable)
  const deleting = method === 'DELETE'
  const response = await fetch(path, {
    signal: deleting ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : signal,
    cache: 'no-store', redirect: 'error',
    ...(body && { method, headers: { 'Content-Type': 'application/json', 'X-YY-Action': '1' },
      body: JSON.stringify(body) }),
  }).catch(() => {
    if (deleting) throw new NoteChanged('无法确认是否已删除，请重新读取笔记。')
    throw new Error('无法连接 Note，请检查服务后重试。')
  })
  const result = await response.json().catch(() => undefined)
  if (!response.ok || !result) {
    if (response.status === 503) throw new Error(unavailable)
    if (deleting && (response.status === 409 || response.ok || response.status >= 500))
      throw new NoteChanged(typeof result?.detail === 'string' ? result.detail : '无法确认删除结果，请重新读取笔记。')
    throw new Error(typeof result?.detail === 'string' ? result.detail : '无法读取 Note 的响应，请重试。')
  }
  return result
}

// Unsubmitted drafts live in this PDF tab. Deletion compares the last saved
// entry with Note's copy, never sending an unsaved edit.
export function paperNotes(
  paper: Item, panel: HTMLElement, signal: AbortSignal, open: (anchor: Anchor, locate?: boolean) => void,
  dismiss: () => void, redraw: () => void, notify: (message: string) => void, sample = false,
) {
  const path = '/api/note/read-notes/' + encodeURIComponent(paper.id)
  const saved = new Map<string, SavedNote>()
  const drafts = new Map<string, Draft>()
  let current: Anchor | undefined
  let failure = '', loading = false, removing = false

  const box = document.createElement('div')
  box.dataset.guide = 'read-note-form'
  box.className = 'rq-popover rq-bubble rn-bubble'
  box.hidden = true
  box.setAttribute('role', 'dialog')
  box.setAttribute('aria-label', '选段笔记')
  box.innerHTML = `
    <div class="rq-card">
      <header><strong>阅读笔记</strong><small></small>
        <button title="编辑笔记">编辑</button><button class="rq-close">收起</button>
      </header>
      <div class="rq-scroll" tabindex="0"><blockquote></blockquote><div class="rn-body"></div></div>
      <div class="rq-compose">
        <div class="rq-field"><textarea aria-label="笔记内容" placeholder="写下你的思考…" rows="3"></textarea></div>
        <div class="rn-status" role="status"></div>
        <footer><small>保存到 Note · Read个人笔记</small>
          <button class="rn-retry">重新读取</button><button>取消</button><button class="rn-save">保存笔记</button>
        </footer>
      </div>
    </div>`
  const [edit, close, retry, cancel, save] = box.querySelectorAll('button')
  if (sample) {
    box.querySelector('footer small')!.textContent = '示例笔记仅在当前标签有效'
    save.dataset.guide = 'read-example-save'
  } else panel.dataset.guide = 'read-notes-list'
  const field = box.querySelector('textarea')!
  const status = box.querySelector<HTMLElement>('.rn-status')!
  const body = box.querySelector<HTMLElement>('.rn-body')!
  const scroll = box.querySelector<HTMLElement>('.rq-scroll')!
  box.querySelector('strong')!.prepend(icon(NotebookPen))
  edit.prepend(icon(Pencil))
  edit.setAttribute('aria-label', edit.title)
  const trash = deleteButton(false)
  trash.onclick = () => { if (current) void removeNote(current.id) }
  edit.after(trash)
  close.prepend(icon(Minus))
  save.prepend(icon(Check))
  panel.innerHTML = '<div><span role="status"></span><button title="刷新笔记" aria-label="刷新笔记"></button></div><ol></ol>'
  const refresh = panel.querySelector('button')!
  refresh.append(icon(RefreshCw))

  function deleteButton(draft: boolean) {
    const button = document.createElement('button')
    button.className = 'rn-trash'
    button.title = draft ? '删除草稿' : '删除笔记'
    button.setAttribute('aria-label', button.title)
    button.setAttribute('aria-haspopup', 'dialog')
    button.append(icon(Trash2))
    return button
  }

  async function removeNote(id: string) {
    const note = saved.get(id), draft = drafts.get(id)
    if (removing || loading || signal.aborted || draft?.saving || (note && draft)) return
    const entry = note ?? draft
    if (!entry) return
    removing = true
    const result = await confirmNoteDelete({
      page: 'page' in entry ? entry.page : entry.anchor.rects[0].page,
      text: entry.text, draft: !note, sample, signal,
      async remove() {
        if (!note || sample) return
        const response = await request(path, signal, note, 'DELETE')
        if (response.deleted !== true || response.id !== id) throw new NoteChanged('请重新读取笔记，核对删除结果。')
      },
    })
    removing = false
    if (signal.aborted || result === 'cancel') return
    if (result === 'reload') {
      await load()
      if (signal.aborted) return
      if (failure) notify(failure)
      else if (current?.id === id && !saved.has(id)) dismiss()
      return
    }
    saved.delete(id)
    drafts.delete(id)
    if (current?.id === id) dismiss()
    else redraw()
    list()
    const target = panel.hidden ? box.closest('.yy-pdf-reader')?.querySelector<HTMLElement>('.yy-pdf-scroller') : refresh
    target?.focus({ preventScroll: true })
    notify(note ? '已删除笔记' : '已删除草稿')
  }

  function anchors() {
    const result = new Map<string, Anchor>()
    for (const { id, quote, rects } of saved.values()) result.set(id, { id, text: quote, rects })
    for (const { anchor, text } of drafts.values()) if (text.trim()) result.set(anchor.id, anchor)
    if (current) result.set(current.id, current)
    return [...result.values()]
  }

  function list() {
    if (panel.hidden) return
    const items = anchors().sort((a, b) => a.rects[0].page - b.rects[0].page || a.rects[0].y - b.rects[0].y)
    panel.querySelector('span')!.textContent = failure || (loading ? '正在读取笔记…' : items.length
      ? '共 ' + items.length + ' 条笔记' : '选中 PDF 文字，点击「记笔记」即可添加。')
    refresh.disabled = loading || [...drafts.values()].some(d => d.saving)
    const rows = panel.querySelector('ol')!
    rows.replaceChildren()
    for (const anchor of items) {
      const row = document.createElement('li')
      const button = document.createElement('button')
      const info = document.createElement('small')
      const draft = drafts.get(anchor.id)
      info.textContent = '第 ' + anchor.rects[0].page + ' 页' + (draft ? ' · 草稿' : '')
      const summary = document.createElement('span')
      summary.textContent = draft?.text || saved.get(anchor.id)?.text || ''
      button.append(info, summary)
      button.title = '定位笔记原文 · ' + anchor.text.slice(0, 80)
      button.onclick = () => open(anchor, true)
      const remove = deleteButton(!saved.has(anchor.id))
      const editing = !!draft && saved.has(anchor.id)
      remove.disabled = loading || !!draft?.saving || editing
      if (editing) remove.title = '请先保存或取消编辑'
      remove.onclick = () => void removeNote(anchor.id)
      row.append(button, remove)
      rows.append(row)
    }
  }

  function render() {
    if (!current) return
    const { id, text, rects } = current
    const note = saved.get(id), draft = drafts.get(id)
    const writing = !!draft || !note
    const conflict = !!draft && draft.previousText !== note?.text
    const issue = rects.length > 512 || text.length > 16000 ? '选段过长，请缩短后再试。'
      : (draft?.text.length ?? 0) > 8000 ? '笔记不能超过 8000 字。' : ''
    const blocked = !sample && !isPluginEnabled('note') ? unavailable : failure
    const busy = !!draft?.saving
    box.querySelector('header small')!.textContent = '第 ' + rects[0].page + ' 页'
    box.querySelector('blockquote')!.textContent = text
    body.textContent = note && (!writing || conflict) ? (conflict ? '最新笔记\n' : '') + note.text : ''
    edit.hidden = writing
    trash.hidden = writing
    trash.disabled = loading
    box.querySelector<HTMLElement>('.rq-compose')!.hidden = !writing
    field.readOnly = busy
    if (field.value !== (draft?.text ?? '')) field.value = draft?.text ?? ''
    status.textContent = issue || blocked || draft?.error || (loading ? '正在读取笔记…' : conflict
      ? '原笔记已更改，请核对后再保存。' : busy ? '正在保存…' : '')
    retry.hidden = !(blocked || draft?.error)
    retry.disabled = loading || busy
    save.disabled = !!blocked || !!issue || busy || loading || !draft?.text.trim() || note?.text === draft.text
    cancel.disabled = busy
  }

  async function load() {
    if (sample || loading || removing || [...drafts.values()].some(d => d.saving)) return list()
    loading = true
    failure = ''
    list()
    render()
    try {
      const { items } = await request(path, signal) as { items: SavedNote[] }
      if (signal.aborted) return
      if (!Array.isArray(items) || !items.every(validNote)) throw new Error('无法读取笔记，请检查 Note。')
      saved.clear()
      for (const item of items) saved.set(item.id, item)
      for (const draft of drafts.values()) draft.error = ''
    } catch (error) { failure = (error as Error).message }
    finally {
      loading = false
      if (!signal.aborted) { list(); render(); redraw() }
    }
  }

  async function submit() {
    if (!current || save.disabled) return
    const { id, text: quote, rects } = current
    const draft = drafts.get(id)
    if (!draft || draft.saving) return
    draft.saving = true
    draft.error = ''
    render()
    try {
      const note = sample ? { id, quote, page: rects[0].page, rects, text: draft.text, createdAt: new Date().toISOString() }
        : await request(path, signal, {
        id, title: (paper.title?.replace(/\p{Cc}+/gu, ' ').trim() || paper.name).slice(0, 1000),
        filename: paper.name, quote, page: rects[0].page, rects, text: draft.text, previousText: saved.get(id)?.text,
      }) as SavedNote
      if (signal.aborted) return
      if (!validNote(note) || note.id !== id || note.quote !== quote || note.text !== draft.text)
        throw new Error('保存结果未确认，请重新读取。')
      saved.set(id, note)
      drafts.delete(id)
      if (current?.id === id) {
        scroll.scrollTop = 0
        if (box.contains(document.activeElement)) scroll.focus({ preventScroll: true })
        box.dispatchEvent(new CustomEvent(sample ? 'read:example-saved' : 'read:note-saved', {bubbles:true}))
      }
    } catch (error) { draft.error = (error as Error).message }
    finally {
      draft.saving = false
      if (!signal.aborted) { list(); render(); redraw() }
    }
  }

  function focus() {
    const target = current && !drafts.has(current.id) && saved.has(current.id) ? scroll : field
    target.focus({ preventScroll: true })
  }
  edit.onclick = () => {
    if (!current) return
    const text = saved.get(current.id)!.text
    drafts.set(current.id, { anchor: current, previousText: text, text })
    render()
    focus()
    field.setSelectionRange(text.length, text.length)
  }
  field.oninput = () => {
    if (!current) return
    const draft = drafts.get(current.id) ?? { anchor: current, previousText: saved.get(current.id)?.text, text: '' }
    draft.text = field.value
    drafts.set(current.id, draft)
    render()
  }
  box.onkeydown = event => {
    if (event.isComposing) return
    if (event.key === 'Escape') { event.stopPropagation(); dismiss() }
    if (event.target === field && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      void submit()
    }
  }
  cancel.onclick = () => {
    if (!current) return
    drafts.delete(current.id)
    if (!saved.has(current.id)) dismiss()
    else render()
  }
  save.onclick = submit
  close.onclick = dismiss
  retry.onclick = refresh.onclick = load
  return {
    box, anchors, load, focus,
    async practice(placeholder: string, commit: boolean) {
      if (!sample || !current) return
      const { id } = current
      const note = saved.get(id)
      if (!drafts.get(id)?.text.trim()) {
        drafts.set(id, { anchor: current, text: note?.text ?? placeholder, previousText: note?.text })
        render()
      }
      if (commit) {
        if (!save.disabled) await submit()
        else if (note) drafts.delete(id)
        dismiss()
      } else focus()
    },
    active: (id: string) => current?.id === id,
    open(anchor: Anchor) {
      current = anchorOf(anchor)
      scroll.scrollTop = 0
      render()
    },
    hide() {
      if (!current) return false
      const draft = drafts.get(current.id)
      if (draft && !draft.saving && draft.text === (draft.previousText ?? '')) drafts.delete(current.id)
      current = undefined
      return true
    },
    pin(anchor: Anchor) {
      const button = document.createElement('button')
      button.className = 'rq-pin rn-pin'
      if (sample) button.dataset.guide = 'read-example-pin'
      button.append(icon(NotebookPen))
      const draft = drafts.has(anchor.id)
      button.toggleAttribute('data-draft', draft)
      button.setAttribute('aria-label', draft ? '继续编辑笔记' : '展开笔记')
      button.title = (draft ? '未保存 · ' : '') + (drafts.get(anchor.id)?.text || saved.get(anchor.id)?.text || '').slice(0, 80)
      button.onclick = () => open(anchor)
      return button
    },
  }
}
