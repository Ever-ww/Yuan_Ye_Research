import { ChevronLeft, ChevronRight, Download, FileText, Maximize, Minimize, Minus, Plus, X, createElement } from 'lucide'
import { buildInfo, pdfUrl, sync, type BuildResult, type PreviewHooks } from './client'
import { draw, findText, highlight, paper, release, size } from './paper'
import { selectionMenu } from './selection'
import { compilerCard } from '../tinytex'
import './preview.css'

export { getCompilers, compile, buildInfo } from './client'
export type { BuildResult, PdfSelection, PreviewHooks } from './client'

type Position = { page: number; offset: number; zoom: string }
type DocumentState = Awaited<ReturnType<typeof paper>>

// A preview without a project ID accepts only a caller-owned example PDF.
// It never consults the project service or persists reading positions.
export function createPreview(host: HTMLElement, id: string | null, hooks: PreviewHooks) {
  const lifetime = new AbortController()
  const { signal } = lifetime
  const root = document.createElement('div')
  root.className = 'wp-preview'
  root.innerHTML =
    '<div class="wp-toolbar" role="group" aria-label="PDF 预览工具">' +
      '<strong><span>PDF 预览</span></strong>' +
      '<div><button></button><input aria-label="预览页码" value="1" inputmode="numeric">' +
      '<span class="wp-total">/ 1</span><button></button><i></i><button></button>' +
      '<select aria-label="预览缩放"><option value="width">适合页宽</option>' +
      '<option value="page">整页</option><option value="custom" hidden>100%</option>' +
      '<option>50%</option><option>75%</option><option>100%</option><option>125%</option>' +
      '<option>150%</option><option>200%</option></select><button></button></div>' +
      '<div><a title="下载 PDF" aria-label="下载 PDF" download="paper.pdf"></a><button></button></div>' +
    '</div><div class="wp-warning" hidden><span role="status">PDF 预览含排版错误</span>' +
      '<div><button type="button">查看日志</button><button type="button"></button></div></div>' +
    '<div class="wp-area" tabindex="0" role="region" aria-label="编译结果">' +
      '<div class="wp-stack"></div></div><div class="wp-empty" role="status"></div>'
  host.append(root)
  const area = root.querySelector<HTMLElement>('.wp-area')!
  const toolbar = root.querySelector<HTMLElement>('.wp-toolbar')!
  const warning = root.querySelector<HTMLElement>('.wp-warning')!
  const [showLog, dismiss] = warning.querySelectorAll('button')
  showLog.hidden = !hooks.showLog
  showLog.onclick = () => hooks.showLog?.()
  const stack = root.querySelector<HTMLElement>('.wp-stack')!
  const empty = root.querySelector<HTMLElement>('.wp-empty')!
  const page = root.querySelector('input')!
  const zoom = root.querySelector('select')!
  const download = root.querySelector('a')!
  const [prev, next, less, more, expand] = toolbar.querySelectorAll('button')
  expand.className = 'wp-expand'
  const pdfIcon = createElement(FileText, { 'aria-hidden': 'true' })
  toolbar.querySelector('strong')!.prepend(pdfIcon)
  download.append(createElement(Download, { 'aria-hidden': 'true' }))
  const storageKey = 'yy-write:pdf:' + id
  const warningKey = storageKey + ':dismissed-warning'
  let dismissedRevision: string | null = null
  try { if (id) dismissedRevision = sessionStorage.getItem(warningKey) } catch { /* optional */ }
  function rememberDismissal(value: string | null) {
    if (!id) return
    dismissedRevision = value
    try {
      if (value === null) sessionStorage.removeItem(warningKey)
      else sessionStorage.setItem(warningKey, value)
    } catch { /* use the in-memory value */ }
  }
  button(dismiss, '关闭排版错误提示', X, () => {
    rememberDismissal(revision)
    warning.hidden = true
    area.focus({ preventScroll: true })
  })
  let memory: Position = { page: 1, zoom: 'width', offset: 0 }
  try {
    const value = id && JSON.parse(localStorage.getItem(storageKey) || 'null')
    if (value && Number.isInteger(value.page) && Number.isFinite(value.offset)
        && /^(width|page|[1-9]\d{1,2}%)$/.test(value.zoom)) memory = value
  } catch { /* browser with storage disabled */ }
  let state: DocumentState | undefined
  let revision = ''
  let loading: AbortController | undefined
  let version = 0, scale = 1, saveTimer = 0
  let lastWidth = 0, lastHeight = 0

  function button(el: HTMLButtonElement, name: string, icon: typeof Plus, action: () => void) {
    el.title = name
    el.setAttribute('aria-label', name)
    el.replaceChildren(createElement(icon, { 'aria-hidden': 'true' }))
    el.onclick = action
  }
  function large(on: boolean) {
    root.classList.toggle('wp-big', on)
    button(expand, on ? '还原预览' : '放大预览', on ? Minimize : Maximize, () => large(!on))
  }
  function restore() {
    if (root.classList.contains('wp-big')) large(false)
  }
  large(false)
  const clear = selectionMenu(root, stack, id, () => revision, hooks, () => large(false), signal)
  button(prev, '预览上一页', ChevronLeft, () => jump(memory.page - 1))
  button(next, '预览下一页', ChevronRight, () => jump(memory.page + 1))
  button(less, '缩小 PDF', Minus, () => changeZoom((Math.round(scale * 75) - 10) + '%'))
  button(more, '放大 PDF', Plus, () => changeZoom((Math.round(scale * 75) + 10) + '%'))
  document.addEventListener('keydown', event => {
    if (!root.clientWidth || event.key !== 'Escape' || document.querySelector('dialog[open]')) return
    clear()
    if (root.classList.contains('wp-big')) {
      event.preventDefault()
      large(false)
    }
  }, { signal })
  page.onfocus = () => page.select()
  page.onkeydown = event => {
    if (event.key === 'Escape') page.value = String(memory.page)
    if (event.key === 'Enter' || event.key === 'Escape') page.blur()
  }
  page.onblur = () => {
    if (/^\d+$/.test(page.value) && Number(page.value) !== memory.page) jump(Number(page.value))
    page.value = String(memory.page)
  }
  zoom.onchange = () => changeZoom(zoom.value)

  function remember() {
    clearTimeout(saveTimer)
    if (!state || !id) return
    try { localStorage.setItem(storageKey, JSON.stringify(memory)) } catch { /* optional */ }
  }
  function update() {
    const count = state?.sheets.length ?? 0
    toolbar.classList.toggle('wp-unavailable', !count)
    download.toggleAttribute('hidden', !count)
    page.disabled = zoom.disabled = !count
    prev.disabled = !count || memory.page <= 1
    next.disabled = memory.page >= count
    less.disabled = !count || scale <= 0.2
    more.disabled = !count || scale >= 16 / 3
    if (document.activeElement !== page) page.value = String(memory.page)
    toolbar.querySelector('.wp-total')!.textContent = '/ ' + count
    const percent = Math.round(75 * scale) + '%'
    zoom.title = '预览缩放 · ' + percent
    zoom.options[2].text = percent
    zoom.value = Array.from(zoom.options).some(o => o.value === memory.zoom) ? memory.zoom : 'custom'
  }
  function jump(value: number) {
    if (!state) return
    memory.page = Math.max(1, Math.min(value, state.sheets.length))
    memory.offset = 0
    area.scrollTop = state.sheets[memory.page - 1].element.offsetTop - 12
    update()
  }
  area.onscroll = () => {
    clear()
    if (!state || !area.clientHeight) return
    const sheets = state.sheets
    let n = memory.page
    // Source jumps put the matched line at the centre, including a line near
    // the top of a page. Count the sheet containing that line, not its neighbour.
    const target = area.scrollTop + Math.min(area.clientHeight / 2, sheets[0].element.offsetHeight / 2)
    while (n < sheets.length && sheets[n].element.offsetTop <= target) n++
    while (n > 1 && sheets[n - 1].element.offsetTop > target) n--
    const current = sheets[n - 1].element
    memory.offset = (area.scrollTop + 12 - current.offsetTop) / Math.max(1, current.offsetHeight)
    if (n !== memory.page) { memory.page = n; update() }
    clearTimeout(saveTimer)
    saveTimer = window.setTimeout(remember, 350)
  }

  const observer = new IntersectionObserver(entries => {
    if (!state) return
    for (const entry of entries) {
      const target = entry.target as HTMLElement
      const sheet = state.sheets[Number(target.dataset.page) - 1]
      if (!sheet || sheet.element !== target) continue
      sheet.active = entry.isIntersecting
      if (entry.isIntersecting) void draw(sheet, state.pdf, state.engine, scale)
      else release(sheet)
    }
  }, { root: area, rootMargin: '40% 0px' })

  function resize(force = false) {
    if (!state || !area.clientWidth || !area.clientHeight) return
    if (!force && lastWidth === area.clientWidth && lastHeight === area.clientHeight) return
    lastWidth = area.clientWidth
    lastHeight = area.clientHeight
    const first = state.sheets[0]
    const fit = (lastWidth - Math.min(100, Math.max(26, lastWidth * 0.1))) / first.width
    const value = memory.zoom === 'width' ? fit : memory.zoom === 'page'
      ? Math.min(fit, (lastHeight - 26) / first.height) : parseInt(memory.zoom, 10) / 75
    const newScale = Math.min(16 / 3, Math.max(.2, value))
    if (!force && newScale === scale) return
    clear()
    scale = newScale
    for (const sheet of state.sheets) {
      size(sheet, scale)
      if (sheet.active) {
        release(sheet)
        void draw(sheet, state.pdf, state.engine, scale)
      }
    }
    const anchor = state.sheets[memory.page - 1].element
    area.scrollTop = anchor.offsetTop - 12 + memory.offset * anchor.offsetHeight
    area.scrollLeft = (area.scrollWidth - area.clientWidth) / 2
    update()
  }
  const resizer = new ResizeObserver(() => resize())
  resizer.observe(area)
  function changeZoom(value: string) {
    memory.zoom = value.endsWith('%') ? Math.max(15, Math.min(400, parseInt(value, 10))) + '%' : value
    resize(true)
    remember()
  }
  function reset() {
    clear()
    remember()
    loading?.abort()
    observer.disconnect()
    for (const sheet of state?.sheets ?? []) release(sheet)
    stack.replaceChildren()
    state = undefined
    download.removeAttribute('href')
    warning.hidden = true
    update()
  }
  let stopSetup: (() => void) | undefined
  function message(label: string) {
    stopSetup?.()
    stopSetup = undefined
    empty.hidden = !label
    empty.textContent = label
    if (label) empty.prepend(pdfIcon.cloneNode(true))
  }
  async function refresh(result?: BuildResult, exampleUrl?: string) {
    const stamp = ++version
    // A new compilation can produce different errors even with unchanged source.
    if (result?.ok || result?.previewWithErrors) rememberDismissal(null)
    try {
      if (!result) {
        if (!id) return
        result = await buildInfo(id, signal)
      }
      if (!result.ok && !result.previewWithErrors && state && result.hasPdf &&
          (!result.pdfRevision || result.pdfRevision === revision)) return
      if (signal.aborted || stamp !== version) return
      reset()
      if (!result.hasPdf) {
        message('编译后在这里预览 PDF')
        if (id) stopSetup = compilerCard(empty)
        return
      }
      message('正在打开 PDF…')
      revision = result.pdfRevision || result.revision
      const url = id ? pdfUrl(id, revision) : exampleUrl
      if (!url) return message('示例 PDF 不可用。')
      if (!id) {
        download.href = url
        download.hidden = false
        download.download = 'Sparse-Attention.pdf'
      }
      loading = new AbortController()
      const nextPaper = await paper(url, loading.signal)
      if (signal.aborted || stamp !== version) return
      state = nextPaper
      warning.hidden = !result.previewWithErrors || revision === dismissedRevision
      if (id) download.download = result.previewWithErrors ? 'paper-preview.pdf' : 'paper.pdf'
      download.title = result.previewWithErrors ? '下载含排版错误的预览 PDF' : '下载 PDF'
      download.setAttribute('aria-label', download.title)
      download.href = url
      memory.page = Math.max(1, Math.min(memory.page, state.sheets.length))
      for (const sheet of state.sheets) {
        stack.append(sheet.element)
        observer.observe(sheet.element)
      }
      message('')
      resize(true)
    } catch (error) {
      if (!signal.aborted && stamp === version) {
        if (state) hooks.notify((error as Error).message)
        else message('无法打开预览，请重新编译。')
      }
    }
  }
  async function locate(path: string, line: number, column = 1) {
    if (!id || !state) return hooks.notify('请先编译论文。')
    const current = state
    try {
      const match = await sync(id, { path, line, column, revision }, signal)
      if (state !== current) return
      if (match.text) {
        const found = await findText(current.pdf, match.text, loading!.signal)
        if (current !== state) return
        if (found) {
          jump(found.page)
          highlight(state.sheets[found.page - 1], found.key)
          return
        }
      }
      const sheet = match.page && state.sheets[match.page - 1]
      if (!sheet || match.x === undefined || match.y === undefined) {
        hooks.notify('无法定位此行，请选择完整正文或安装 SyncTeX。')
        return
      }
      jump(sheet.number)
      const mark = document.createElement('i')
      mark.className = 'wp-box wp-flash'
      const height = Math.max(10, match.height || 12)
      mark.style.left = match.x * scale + 'px'
      mark.style.top = (match.y - height) * scale + 'px'
      mark.style.width = (match.width || 46) * scale + 'px'
      mark.style.height = height * scale + 'px'
      sheet.element.append(mark)
      mark.scrollIntoView({ block: 'center', inline: 'nearest' })
      window.setTimeout(() => mark.remove(), 5000)
    } catch (error) {
      if (state === current && !signal.aborted) hooks.notify((error as Error).message)
    }
  }
  message('正在检查编译结果…')
  update()
  if (id) void refresh()
  function sample(url: string) {
    if (id) return
    return refresh({ ok: true, hasPdf: true, revision: 'sample', engine: '', log: '', issues: [] }, url)
  }
  function reveal(expected: string) {
    if (!state || revision !== expected) return hooks.notify('当前没有这次答复对应的 PDF 预览。')
    large(true)
    root.scrollIntoView({block:'nearest'})
  }
  return { refresh, locate, restore, reveal, sample, destroy() {
    lifetime.abort()
    stopSetup?.()
    resizer.disconnect()
    reset()
    root.remove()
  } }
}
