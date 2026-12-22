import { Bookmark, ChevronDown, ChevronUp, Highlighter, List, Minus, Plus, Search, X, createElement } from 'lucide'
import { api, type Item } from './api'
import type { PDFDocumentProxy, PDFPageProxy, RenderTask, TextLayer } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
import './reader.css'
import { drawRects, selectionRects, type PageRect } from './annotation-store'
import { createAnnotations } from './annotations'
import type { ReadSample } from './sample-paper'

// Destroying a PDF.js worker can leave a pending document/page promise
// unsettled. Rapidly switching library selections must always release callers.
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
    if (signal.aborted) cancel()
  })
}

async function loadPdf(id: string, signal: AbortSignal, sample?: ReadSample) {
  // Use matching compatibility builds in both JS contexts. Chromium 141 lacks
  // Map.getOrInsertComputed, used for range requests and page rendering.
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  signal.throwIfAborted()
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
  const resource = (name: string) => new URL(`/pdfjs/${name}/`, location.origin).href
  const task = pdfjs.getDocument({
    ...(sample ? { data: sample.data } : { url: api.pdf(id) }),
    cMapUrl: resource('cmaps'),
    cMapPacked: true,
    standardFontDataUrl: resource('standard_fonts'),
    wasmUrl: resource('wasm'),
    iccUrl: resource('iccs'),
    disableWorkerRendering: true,
  })
  signal.addEventListener('abort', () => { void task.destroy().catch(() => {}) }, { once: true })
  const pdf = await abortable(task.promise, signal)
  signal.throwIfAborted()
  return { pdf, pdfjs }
}

export async function thumbnail(id: string, canvas: HTMLCanvasElement, signal: AbortSignal) {
  const job = new AbortController()
  const cancel = () => job.abort()
  signal.throwIfAborted()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const { pdf } = await loadPdf(id, job.signal)
    const page = await abortable(pdf.getPage(1), signal)
    signal.throwIfAborted()
    const { width, height } = page.getViewport({ scale: 1 })
    const viewport = page.getViewport({ scale: Math.min(560 / width, 740 / height) })
    canvas.width = Math.ceil(viewport.width)
    canvas.height = Math.ceil(viewport.height)
    await abortable(page.render({ canvas, viewport }).promise, signal)
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
  }
}

interface Sheet {
  element: HTMLDivElement
  number: number
  width: number
  height: number
  job?: AbortController
  painting?: Promise<void>
  text?: string
  notice?: string
}

interface Hit {
  page: number
  start: number
  end: number
}

function matches(text: string, query: string, page: number): Hit[] {
  // Ignore line breaks and spaces between PDF runs. Keep the original UTF-16 offsets
  // so a match can span several positioned text nodes without changing the layer.
  const offsets: number[] = []
  let key = ''
  for (let i = 0; i < text.length; i++) {
    if (/\s|\u00ad/.test(text[i])) continue
    const char = text[i].toLowerCase()
    key += char
    for (let j = 0; j < char.length; j++) offsets.push(i)
  }
  const hits = []
  for (let i = key.indexOf(query); i >= 0; i = key.indexOf(query, i + query.length)) {
    hits.push({ page, start: offsets[i], end: offsets[i + query.length - 1] + 1 })
  }
  return hits
}

// Store highlight geometry relative to the paper. The browser keeps only one
// native selection across all tabs, and offscreen text layers may be recycled.
const SELECTION_DELAY_MS = 250

function sameRange(a: AbstractRange, b: AbstractRange) {
  return a.startContainer === b.startContainer && a.startOffset === b.startOffset
    && a.endContainer === b.endContainer && a.endOffset === b.endOffset
}

function captureSelection(stack: HTMLElement, sheets: Sheet[], range: Range) {
  const chunks: string[] = []
  const rects: PageRect[] = []
  let offset = 0
  let page = 0
  stack.querySelectorAll('.yy-pdf-selection').forEach(mark => mark.remove())
  for (const layer of stack.querySelectorAll<HTMLElement>('.textLayer')) {
    if (!range.intersectsNode(layer)) continue
    const part = range.cloneRange()
    if (!layer.contains(range.startContainer)) part.setStart(layer, 0)
    if (!layer.contains(range.endContainer)) part.setEnd(layer, layer.childNodes.length)
    const fragment = part.cloneContents()
    fragment.querySelectorAll('br').forEach(br => br.replaceWith('\n'))
    const text = fragment.textContent?.trim()
    if (!text) continue
    const n = Number(layer.parentElement!.dataset.pageNumber)
    if (!page) {
      page = n
      const prefix = document.createRange()
      prefix.selectNodeContents(layer)
      prefix.setEnd(part.startContainer, part.startOffset)
      offset = prefix.toString().length + (fragment.textContent?.match(/^\s*/)?.[0].length ?? 0)
    }
    chunks.push(text)
    const sheet = sheets[n - 1].element
    const boxes = selectionRects(sheet, part, n)
    rects.push(...boxes)
    drawRects(sheet, boxes, 'yy-pdf-selection')
  }
  const text = chunks.join('\n').replace(/(\p{L})-\n(?=\p{Ll})/gu, '$1')
    .replace(/(\p{Script=Han})\n(?=\p{Script=Han})/gu, '$1').split(/\n[ \t]*\n+/).map(chunk => chunk.replace(/\s+/g, ' ').trim()).join('\n\n').trim()
  if (page && text) return { text, page, rects, offset }
}

export function createReader(
  container: HTMLElement,
  item: Item,
  onSelection: (text: string, page: number) => void,
  onBookmarkChange?: () => void,
  sample?: ReadSample,
) {
  const lifetime = new AbortController()
  const { signal } = lifetime
  const root = document.createElement('div')
  root.className = 'yy-pdf-reader'
  root.innerHTML = `
    <div class="yy-pdf-toolbar" role="group" aria-label="阅读工具" data-guide="read-controls">
      <div><button data-action="index">目录</button><span class="yy-pdf-rule"></span><button data-action="star"></button><button data-action="highlights"></button></div>
      <div>
        <button data-action="prev"></button><button data-action="next"></button>
        <input aria-label="当前页" inputmode="numeric" disabled value="1" autocomplete="off">
        <span class="yy-pdf-total"></span><span class="yy-pdf-rule"></span>
        <button data-action="minus"></button><button class="yy-pdf-zoom" data-action="fit">100%</button><button data-action="plus"></button>
      </div>
      <button data-action="find"></button>
    </div>
    <div class="yy-pdf-stage">
      <div class="yy-pdf-scroller" role="region" tabindex="0" aria-label="PDF 正文" data-guide="read-page"><div class="yy-pdf-stack"></div></div>
      <aside class="yy-pdf-index" hidden>
        <div><button data-action="outline">目录</button><button data-action="bookmarks">书签</button><button data-action="marks">高亮</button><button data-action="notes">笔记</button><button data-action="closeIndex"></button></div>
        <div class="yy-pdf-outline"></div><div class="yy-pdf-bookmarks" hidden></div>
        <section class="yy-pdf-highlights" aria-label="本文高亮" hidden></section>
        <section class="yy-pdf-notes" aria-label="本文笔记" hidden></section>
      </aside>
      <div class="yy-pdf-search" role="search" hidden>
        <input aria-label="查找文字" type="search" placeholder="在文中查找" maxlength="300">
        <span role="status"></span><button data-action="priorHit"></button><button data-action="nextHit"></button><button data-action="closeSearch"></button>
      </div>
      <div class="yy-pdf-notice" role="status">正在打开 PDF…</div>
    </div>`
  container.append(root)
  const el = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!
  const scroller = el('.yy-pdf-scroller')
  const stack = el('.yy-pdf-stack')
  const pageField = el<HTMLInputElement>('.yy-pdf-toolbar input')
  const indexPanel = el('.yy-pdf-index')
  const outline = el('.yy-pdf-outline')
  const bookmarks = el('.yy-pdf-bookmarks')
  const highlights = el('.yy-pdf-highlights')
  const paperNotes = el('.yy-pdf-notes')
  const searchBar = el('.yy-pdf-search')
  const queryField = el<HTMLInputElement>('.yy-pdf-search input')
  const count = el('.yy-pdf-search span')
  const status = el('.yy-pdf-notice')
  const sheets: Sheet[] = []
  const active = new Set<Sheet>()
  let source: Awaited<ReturnType<typeof loadPdf>>
  let canCopy = false
  let zoom = 100
  let autoFit = true
  let current = 1
  let saved = [...item.bookmarks]
  let noticeTimeout = 0
  let hits: Hit[] = []
  let hitIndex = -1
  let searchId = 0
  let searchTimer = 0
  let pendingHit = false

  function control(name: string, title: string, callback: () => void, icon?: typeof Bookmark) {
    const button = el<HTMLButtonElement>(`[data-action="${name}"]`)
    if (icon) button.prepend(createElement(icon))
    button.title = title
    button.setAttribute('aria-label', title)
    button.addEventListener('click', callback)
    button.disabled = true
    return button
  }

  const index = control('index', '目录', () => showIndex(indexPanel.hidden || !highlights.hidden), List)
  const highlighter = control('highlights', '高亮管理', () => showIndex(indexPanel.hidden || highlights.hidden, 'highlights'), Highlighter)
  index.dataset.guide = 'read-index'
  highlighter.dataset.guide = 'read-highlights'
  const star = control('star', '添加书签', toggleBookmark, Bookmark)
  const prev = control('prev', '上一页', () => go(current - 1), ChevronUp)
  const next = control('next', '下一页', () => go(current + 1), ChevronDown)
  const minus = control('minus', '缩小', () => resize(zoom - 10), Minus)
  const fit = control('fit', '适合页宽', () => resize())
  const plus = control('plus', '放大', () => resize(zoom + 10), Plus)
  const find = control('find', '文内搜索', () => showSearch(searchBar.hidden), Search)
  const outlineTab = control('outline', '文档目录', () => showIndex(true))
  const marksTab = control('bookmarks', '书签', () => showIndex(true, 'bookmarks'))
  const highlightTab = control('marks', '高亮列表', () => showIndex(true, 'highlights'))
  const notesTab = control('notes', '笔记列表', () => showIndex(true, 'notes'))
  notesTab.dataset.guide = 'read-notes-tab'
  control('closeIndex', '关闭目录', () => showIndex(false), X)
  control('priorHit', '上一处', () => showHit(-1), ChevronUp)
  control('nextHit', '下一处', () => showHit(1), ChevronDown)
  control('closeSearch', '关闭查找', () => showSearch(false), X)

  function notice(temporary = '') {
    if (temporary) {
      window.clearTimeout(noticeTimeout)
      noticeTimeout = window.setTimeout(() => { noticeTimeout = 0; notice() }, 3500)
    } else if (noticeTimeout) return
    status.textContent = temporary || sheets[current - 1]?.notice || (canCopy ? '' : '此 PDF 禁止复制，无法划词翻译。')
    status.hidden = !status.textContent
  }

  function updateToolbar() {
    if (document.activeElement !== pageField) pageField.value = String(current)
    prev.disabled = current <= 1
    next.disabled = current >= sheets.length
    const marked = saved.includes(current)
    star.title = marked ? '移除书签' : '添加书签'
    star.setAttribute('aria-label', star.title)
    star.setAttribute('aria-pressed', String(marked))
    notice()
  }

  function go(number: number) {
    if (!sheets.length) return
    current = Math.max(1, Math.min(sheets.length, number))
    scroller.scrollTop = sheets[current - 1].element.offsetTop - 12
    updateToolbar()
  }

  function locatePage() {
    if (!scroller.clientHeight || !sheets.length) return
    let low = 0
    let high = sheets.length - 1
    const y = scroller.scrollTop + Math.min(scroller.clientHeight / 3, sheets[0].element.offsetHeight / 2)
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (sheets[mid].element.offsetTop <= y) low = mid
      else high = mid - 1
    }
    if (current !== low + 1) {
      current = low + 1
      updateToolbar()
    }
  }
  scroller.addEventListener('scroll', locatePage)
  pageField.addEventListener('focus', () => pageField.select())
  pageField.addEventListener('keydown', event => {
    if (event.key === 'Escape') pageField.value = String(current)
    else if (event.key !== 'Enter') return
    pageField.blur()
  })
  pageField.addEventListener('blur', () => {
    if (/^\d+$/.test(pageField.value)) go(Number(pageField.value))
    pageField.value = String(current)
  })

  function showIndex(open: boolean, view: 'outline' | 'bookmarks' | 'highlights' | 'notes' = 'outline') {
    if (open) {
      showSearch(false)
      notes.clear()
    }
    indexPanel.hidden = !open
    index.setAttribute('aria-expanded', String(open && view !== 'highlights'))
    highlighter.setAttribute('aria-expanded', String(open && view === 'highlights'))
    outlineTab.setAttribute('aria-pressed', String(view === 'outline'))
    marksTab.setAttribute('aria-pressed', String(view === 'bookmarks'))
    highlightTab.setAttribute('aria-pressed', String(view === 'highlights'))
    notesTab.setAttribute('aria-pressed', String(view === 'notes'))
    outline.hidden = view !== 'outline'
    bookmarks.hidden = view !== 'bookmarks'
    highlights.hidden = view !== 'highlights'
    paperNotes.hidden = view !== 'notes'
    if (open && !highlights.hidden) notes.showHighlights()
    if (open && !paperNotes.hidden) notes.showNotes()
  }

  function entry(parent: HTMLElement, title: string, depth: number, jump: () => void) {
    const button = document.createElement('button')
    button.textContent = button.title = title
    button.style.paddingLeft = 10 + Math.min(depth, 8) * 12 + 'px'
    button.onclick = jump
    parent.append(button)
  }

  async function loadOutline(pdf: PDFDocumentProxy) {
    try {
      const sections = await pdf.getOutline()
      if (signal.aborted) return
      outline.textContent = sections?.length ? '' : '此 PDF 没有内嵌目录。'
      function add(entries: typeof sections, depth = 0) {
        for (const section of entries) {
          entry(outline, section.title || '未命名章节', depth, async () => {
            try {
              const dest = typeof section.dest === 'string' ? await pdf.getDestination(section.dest) : section.dest
              if (!dest?.length) throw new Error()
              const target = typeof dest[0] === 'number' ? dest[0] : await pdf.getPageIndex(dest[0])
              if (signal.aborted) return
              showIndex(false)
              go(target + 1)
              const top = dest[1]?.name === 'XYZ' ? dest[3] : ['FitH', 'FitBH'].includes(dest[1]?.name) ? dest[2] : null
              if (typeof top === 'number') {
                const page = await pdf.getPage(target + 1)
                if (signal.aborted || current !== target + 1) return
                const viewport = page.getViewport({ scale: 4 / 3 * zoom / 100 })
                const [, y] = viewport.convertToViewportPoint(0, top)
                scroller.scrollTop = sheets[target].element.offsetTop + Math.max(0, y - 16)
              }
            } catch { if (!signal.aborted) notice('未找到此章节在文档中的位置。') }
          })
          if (section.items?.length) add(section.items, depth + 1)
        }
      }
      if (sections) add(sections)
    } catch { outline.textContent = '无法读取文档目录。' }
  }

  function updateBookmarks() {
    bookmarks.textContent = saved.length ? '' : '点击工具栏上的书签图标，标记当前页。'
    for (const page of saved) entry(bookmarks, `第 ${page} 页`, 0, () => { showIndex(false); go(page) })
  }

  async function toggleBookmark() {
    const pages = saved.includes(current) ? saved.filter(n => n !== current) : [...saved, current].sort((a, b) => a - b)
    star.disabled = true
    try {
      const updated = sample ? { bookmarks: pages } : await api.patch(item.id, { bookmarks: pages }, signal)
      if (signal.aborted) return
      saved = item.bookmarks = updated.bookmarks
      updateToolbar()
      updateBookmarks()
      onBookmarkChange?.()
    } catch { if (!signal.aborted) notice('书签保存失败，请重试。') }
    finally { star.disabled = false }
  }

  function markHit() {
    stack.querySelector('.yy-pdf-match')?.remove()
    const hit = hits[hitIndex]
    if (!hit || !scroller.clientWidth) return
    const sheet = sheets[hit.page - 1]
    const layer = sheet.element.querySelector('.textLayer')
    if (!layer) return
    const range = document.createRange()
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT)
    let offset = 0
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const end = offset + (node.textContent?.length ?? 0)
      if (offset <= hit.start && hit.start < end) range.setStart(node, hit.start - offset)
      if (end >= hit.end) {
        range.setEnd(node, hit.end - offset)
        const mark = drawRects(sheet.element, selectionRects(sheet.element, range, sheet.number), 'yy-pdf-match')
        if (mark && pendingHit) {
          pendingHit = false
          mark.scrollIntoView({ block: 'center', inline: 'nearest' })
        }
        break
      }
      offset = end
    }
  }

  function showHit(direction: number) {
    if (!hits.length) return
    hitIndex = (hitIndex + hits.length + direction) % hits.length
    count.textContent = `${hitIndex + 1}/${hits.length}`
    const page = hits[hitIndex].page
    pendingHit = true
    if (current !== page || !sheets[page - 1].job) go(page)
    markHit()
  }

  async function search(id: number, query: string) {
    let failed = false
    for (const sheet of sheets) {
      try {
        if (sheet.text === undefined) {
          const page = await source.pdf.getPage(sheet.number)
          if (id !== searchId) return
          const content = await page.getTextContent()
          if (id !== searchId) return
          sheet.text = content.items.map(run => 'str' in run ? run.str : '').join('')
        }
        hits.push(...matches(sheet.text, query, sheet.number))
        if (hits.length && hitIndex === -1) showHit(1)
        count.textContent = `${hitIndex + 1}/${hits.length}`
      } catch {
        if (id !== searchId) return
        failed = true
      }
    }
    if (!hits.length) count.textContent = '无匹配'
    if (failed) notice('部分页面无法检索。')
  }

  function resetSearch() {
    searchId++
    window.clearTimeout(searchTimer)
    hits = []
    hitIndex = -1
    pendingHit = false
    count.textContent = ''
    stack.querySelector('.yy-pdf-match')?.remove()
  }

  function showSearch(open: boolean) {
    if (open) showIndex(false)
    find.setAttribute('aria-expanded', String(open))
    searchBar.hidden = !open
    if (open) queryField.focus()
    else {
      queryField.value = ''
      resetSearch()
    }
  }
  queryField.addEventListener('input', () => {
    resetSearch()
    const query = queryField.value.replace(/[\s\u00ad]/g, '').toLowerCase()
    if (!query) return
    count.textContent = '查找中'
    searchTimer = window.setTimeout(() => { void search(searchId, query) }, 180)
  })
  queryField.addEventListener('keydown', event => {
    if (event.key === 'Enter') showHit(event.shiftKey ? -1 : 1)
  })
  root.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      if (!searchBar.hidden) { showSearch(false); find.focus() }
      if (!indexPanel.hidden) {
        const trigger = highlights.hidden ? index : highlighter
        showIndex(false)
        trigger.focus()
      }
    }
    if ((event.ctrlKey || event.metaKey) && event.key === 'f' && sheets.length) {
      event.preventDefault()
      showSearch(true)
    }
  })

  function size(sheet: Sheet) {
    sheet.element.style.width = sheet.width * zoom / 100 + 'px'
    sheet.element.style.height = sheet.height * zoom / 100 + 'px'
  }

  function padLastPage() {
    const last = sheets.at(-1)!
    stack.style.paddingBottom = Math.max(12, scroller.clientHeight - last.height * zoom / 100 - 12) + 'px'
  }

  function resize(percent?: number) {
    if (!scroller.clientWidth || !sheets.length) return
    autoFit = percent === undefined
    const w = scroller.clientWidth
    const target = percent ?? Math.round((w - Math.min(w * .16, 140)) / sheets[0].width * 100)
    const nextZoom = Math.min(400, Math.max(20, target))
    fit.textContent = nextZoom + '%'
    minus.disabled = nextZoom <= 20
    plus.disabled = nextZoom >= 400
    if (nextZoom === zoom) return
    const anchor = sheets[current - 1].element
    const offset = (scroller.scrollTop - anchor.offsetTop + 12) / zoom
    const center = (scroller.scrollLeft + w / 2) / scroller.scrollWidth
    zoom = nextZoom
    sheets.forEach(size)
    padLastPage()
    scroller.scrollTop = anchor.offsetTop - 12 + offset * zoom
    scroller.scrollLeft = center * scroller.scrollWidth - w / 2
    for (const sheet of active) {
      release(sheet)
      void render(sheet)
    }
  }

  function release(sheet: Sheet) {
    sheet.job?.abort()
    sheet.job = undefined
    sheet.painting = undefined
    sheet.element.querySelectorAll('canvas,.textLayer,.yy-pdf-match').forEach(node => node.remove())
  }

  // A guide may need a Range before the observer has finished painting. Join
  // the same render task rather than starting a second PDF.js render.
  function render(sheet: Sheet) {
    if (!sheet.job && !signal.aborted) sheet.painting = paint(sheet)
    return sheet.painting
  }

  async function paint(sheet: Sheet) {
    const job = sheet.job = new AbortController()
    const canvas = document.createElement('canvas')
    let page: PDFPageProxy | undefined
    let paint: RenderTask | undefined
    let text: TextLayer | undefined
    job.signal.addEventListener('abort', () => {
      paint?.cancel()
      text?.cancel()
      page?.cleanup()
      canvas.width = canvas.height = 0
    }, { once: true })
    try {
      page = await source.pdf.getPage(sheet.number)
      if (job.signal.aborted) return
      const base = page.getViewport({ scale: 4 / 3 })
      if (base.width !== sheet.width || base.height !== sheet.height) {
        sheet.width = base.width
        sheet.height = base.height
        size(sheet)
        if (sheet.number === sheets.length) padLastPage()
      }
      const viewport = page.getViewport({ scale: 4 / 3 * zoom / 100 })
      const { width, height } = viewport
      // Cap bitmap memory on high-DPI displays, independently of text geometry.
      const ratio = Math.min(devicePixelRatio, 2, Math.sqrt(12_000_000 / (width * height)), 8192 / Math.max(width, height))
      canvas.width = Math.ceil(width * ratio)
      canvas.height = Math.ceil(height * ratio)
      paint = page.render({ canvas, viewport, transform: [ratio, 0, 0, ratio, 0, 0] })
      await paint.promise
      if (job.signal.aborted) return
      sheet.element.prepend(canvas)
      paint = undefined
      if (!canCopy) return
      const layer = document.createElement('div')
      layer.className = 'textLayer'
      layer.style.setProperty('--total-scale-factor', String(viewport.scale * viewport.userUnit))
      // Match the measurement canvas and selectable spans. Inheriting the
      // shell's zh-CN font fallback can stretch a Latin line across the gutter.
      const textContentSource = page.streamTextContent().pipeThrough(new TransformStream({
        transform(chunk, controller) {
          layer.lang = chunk.lang || 'und'
          controller.enqueue({ ...chunk, lang: layer.lang })
        },
      }))
      text = new source.pdfjs.TextLayer({ container: layer, viewport, textContentSource })
      await text.render()
      if (job.signal.aborted) return
      sheet.text = text.textContentItemsStr.join('')
      sheet.notice = sheet.text.trim() ? '' : '此页没有可选文字，暂不支持扫描件划词。'
      sheet.element.append(layer)
      if (hits[hitIndex]?.page === sheet.number) markHit()
    } catch {
      if (!job.signal.aborted) {
        sheet.notice = canvas.isConnected ? '此页文字层无法解析。' : '无法渲染此页，请检查 PDF 文件。'
      }
    } finally {
      if (!job.signal.aborted && current === sheet.number) notice()
    }
  }

  // Keep only the viewport and adjacent paper bitmaps alive. Hidden tabs keep
  // their scroll container and placeholders so switching does not reset position.
  const observer = new IntersectionObserver(entries => {
    if (!scroller.clientWidth) return
    for (const event of entries) {
      const sheet = sheets[Number((event.target as HTMLElement).dataset.pageNumber) - 1]
      if (event.isIntersecting) {
        active.add(sheet)
        void render(sheet)
      } else {
        active.delete(sheet)
        release(sheet)
      }
    }
  }, { root: scroller, rootMargin: '50% 0px' })
  const resizer = new ResizeObserver(() => {
    if (!scroller.clientWidth || !sheets.length) return
    if (autoFit) resize()
    padLastPage()
    if (hits.length) markHit()
  })

  const notes = createAnnotations(item, scroller, stack, n => sheets[n - 1]?.element, notice, signal, highlights, paperNotes,
    () => showIndex(false), clearHighlightSelection, sample?.annotations)
  let dragging = false
  let selectionTimer = 0
  let lastRange: StaticRange | undefined
  let excerpt: ReturnType<typeof captureSelection>
  function cancelPendingSelection() {
    window.clearTimeout(selectionTimer)
  }
  function clearHighlightSelection() {
    // A rapid re-selection of the same passage can coalesce with the clear
    // into one selectionchange event. Invalidate the old range immediately.
    const selection = window.getSelection()
    if (!selection || !stack.contains(selection.anchorNode)) return
    cancelPendingSelection()
    lastRange = undefined
    selection.removeAllRanges()
  }
  function currentRange() {
    if (!canCopy || dragging || document.hidden) return
    const selection = window.getSelection()
    if (!selection?.rangeCount || selection.isCollapsed) return
    const range = selection.getRangeAt(0)
    if (stack.contains(range.commonAncestorContainer) && scroller.clientWidth) return range
  }
  function scheduleSelection() {
    cancelPendingSelection()
    const range = currentRange()
    if (!range) {
      if (!dragging && !document.hidden && scroller.clientWidth && window.getSelection()?.isCollapsed) {
        lastRange = undefined
        notes.cancelSelection()
      }
      return
    }
    if (lastRange && sameRange(range, lastRange)) return
    // A live Range can move when PDF.js recycles a text layer. Check both endpoints and text.
    const snapshot = new StaticRange(range)
    const text = range.toString()
    selectionTimer = window.setTimeout(() => {
      const current = currentRange()
      if (!current || !sameRange(current, snapshot) || current.toString() !== text) return
      const selected = captureSelection(stack, sheets, current)
      if (!selected) return
      lastRange = snapshot
      if (sample) excerpt = selected
      notes.select(selected.text, selected.rects, selected.offset)
      const height = scroller.clientHeight
      onSelection(selected.text, selected.page)
      // An automatic mobile preview can shorten the viewport. Scroll only
      // enough to keep the selected line visible above the newly added row.
      if (scroller.clientHeight < height) {
        const view = scroller.getBoundingClientRect()
        const end = Math.min(view.top + height, current.getBoundingClientRect().bottom)
        if (end > view.bottom) scroller.scrollTop += end - view.bottom + 8
      }
    }, SELECTION_DELAY_MS)
  }
  stack.addEventListener('pointerdown', () => {
    cancelPendingSelection()
    notes.clear()
    dragging = true
    lastRange = undefined
    stack.querySelectorAll('.yy-pdf-selection').forEach(mark => mark.remove())
  })
  document.addEventListener('pointerup', () => {
    if (!dragging) return
    dragging = false
    scheduleSelection()
  }, { signal })
  document.addEventListener('pointercancel', () => { dragging = false }, { signal })
  document.addEventListener('selectionchange', scheduleSelection, { signal })
  document.addEventListener('visibilitychange', cancelPendingSelection, { signal })

  async function start() {
    source = await loadPdf(item.id, signal, sample)
    const { pdf, pdfjs } = source
    const [first, permissions] = await Promise.all([pdf.getPage(1), pdf.getPermissions()])
    if (signal.aborted) return
    canCopy = !permissions || permissions.has(pdfjs.PermissionFlag.COPY)
    const { width, height } = first.getViewport({ scale: 4 / 3 })
    const pages = document.createDocumentFragment()
    for (let number = 1; number <= pdf.numPages; number++) {
      const element = document.createElement('div')
      element.className = 'yy-pdf-page'
      element.dataset.pageNumber = String(number)
      element.setAttribute('role', 'group')
      element.setAttribute('aria-label', `第 ${number} 页`)
      const sheet = { element, number, width, height }
      sheets.push(sheet)
      size(sheet)
      pages.append(element)
    }
    stack.append(pages)
    root.querySelectorAll('button,input').forEach(button => button.removeAttribute('disabled'))
    el('.yy-pdf-total').textContent = `/ ${pdf.numPages}`
    find.disabled = !canCopy
    highlighter.disabled = highlightTab.disabled = notesTab.disabled = !canCopy
    if (canCopy) notes.start()
    resize()
    sheets.forEach(sheet => observer.observe(sheet.element))
    resizer.observe(scroller)
    updateToolbar()
    updateBookmarks()
    void loadOutline(pdf)
  }

  const ready = start().catch(error => {
    if (signal.aborted) return
    status.hidden = false
    status.textContent = error?.name === 'PasswordException'
      ? '此 PDF 需要密码，请上传可直接阅读的版本。'
      : '无法打开 PDF，请检查文件及 Read 服务，关闭此标签后重新打开。'
  })
  async function demonstrate(step: string, sentence: string, draft: string, turn: AbortSignal) {
    if (!sample) return
    cancelPendingSelection()
    showIndex(false)
    showSearch(false)
    notes.clear()
    await abortable(ready, turn)
    turn.throwIfAborted()
    signal.throwIfAborted()
    const sheet = sheets[0]
    if (!sheet) throw Error('无法打开示例论文。')
    if (!excerpt || step === 'select' || step === 'library') {
      active.add(sheet)
      // A resize can replace the text layer while the PDF is being painted.
      let pending
      do {
        pending = render(sheet)
        if (pending) await abortable(pending, turn)
        turn.throwIfAborted()
        signal.throwIfAborted()
      } while (sheet.painting !== pending)
      if (step === 'library') {
        excerpt = undefined
        go(1)
        return
      }
      const line = [...sheet.element.querySelectorAll('.textLayer span')].find(el => el.textContent === sentence)
      if (!line) throw Error('未能定位示例摘要。')
      const range = new Range()
      range.selectNodeContents(line)
      excerpt = captureSelection(stack, sheets, range)
    } else {
      drawRects(sheet.element, excerpt.rects, 'yy-pdf-selection')
    }
    if (!excerpt?.rects.length) throw Error('未能定位示例选段。')
    sheet.element.querySelector('.yy-pdf-selection i')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const { text, page, rects, offset } = excerpt
    onSelection(text, page)
    await notes.select(text, rects, offset, {
      turn, draft: step === 'note' || step === 'locate' ? draft : undefined, save: step === 'locate',
    })
    // Margin icons are packed together on the next frame.
    if (step === 'locate') await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  }
  return {
    demonstrate, cancelPendingSelection,
    destroy() {
      observer.disconnect()
      resizer.disconnect()
      window.clearTimeout(noticeTimeout)
      cancelPendingSelection()
      resetSearch()
      active.forEach(release)
      lifetime.abort()
      root.remove()
    },
  }
}
