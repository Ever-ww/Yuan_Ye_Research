import { BookOpen, Download, FileText, Play, RefreshCw, X } from 'lucide'
import { api, button, div, el, icon, request, select } from './ui'
import { getCompilers } from './preview/client'
import { engines, tinyTeX } from './settings'
import './preview/preview.css'
import './sample.css'

type Source = { main: string; files: Record<string, string> }

/** This view has no Project, Session, assistant, local storage or autosave. */
export function showSample(views: HTMLElement) {
  if (views.querySelector('.ww-sample')) return
  const life = new AbortController()
  const { signal } = life
  const source = el('pre', 'ws-source')
  const files = div('ws-files')
  files.dataset.guide = 'write-source-files'
  const engine = select('示例编译器', [])
  const status = el('span', 'ws-status', '正在检测本机编译器…')
  status.setAttribute('role', 'status')
  const refresh = button('重新检测编译环境', RefreshCw, check)
  const compiler = div('ww-row', engine, refresh)
  const install = tinyTeX()
  const start = button('编译示例', Play, build, true, 'primary')
  start.dataset.guide = 'write-try-compile'
  start.disabled = install.hidden = true
  const download = button('下载示例 ZIP', Download, saveArchive, true, 'ws-download')
  download.dataset.guide = 'write-download'
  const exit = button('关闭示例', X, close, true)
  const page = div('ws-page')
  const pdf = el('a', '', '下载 PDF')
  pdf.download = 'Sparse-Attention.pdf'
  pdf.hidden = true
  const preview = div('ws-preview', div('ws-files', icon(FileText), el('strong', 'ww-grow', 'PDF 预览'), pdf), page)
  const footer = div('ws-footer', compiler, status, install, start)
  footer.dataset.guide = 'write-engine'
  const root = div('ww-sample',
    div('ws-header', icon(BookOpen, 19), el('strong', 'ww-grow', 'Sparse Attention for Long Sequences'),
      el('small', '', '只读示例'), download, exit),
    div('ws-body', div('ws-editor', files, source), preview),
    footer)
  root.setAttribute('role', 'region')
  root.setAttribute('aria-label', '示例论文')
  const announce = (type: string) => root.dispatchEvent(new CustomEvent(type, { bubbles: true }))
  let releasePdf: (() => void) | undefined
  let archive: string | undefined
  async function saveArchive() {
    download.disabled = true
    try {
      if (!archive) {
        const response = await request('/sample.zip', undefined, 'GET', signal)
        if (!response.headers.get('content-type')?.includes('application/zip')) throw Error('未能获取示例 ZIP。')
        const blob = await response.blob()
        if (signal.aborted) return
        archive = URL.createObjectURL(blob)
      }
      const file = el('a')
      file.href = archive
      file.download = 'Sparse-Attention.zip'
      file.click()
      announce('write:downloaded')
    } finally { download.disabled = false }
  }
  function placeholder(message: string, detail: string) {
    page.replaceChildren(div('ws-placeholder', icon(FileText, 34), el('strong', '', message), el('span', '', detail)))
  }
  function close() {
    life.abort()
    releasePdf?.()
    if (archive) URL.revokeObjectURL(archive)
    root.remove()
  }
  root.addEventListener('write:clear-sample', close, { once: true })
  views.append(root)
  placeholder('等待编译', '点击「编译示例」在本机临时目录生成 PDF。关闭示例后清理预览，下载的文件由你保留。')

  async function load() {
    source.textContent = '正在读取示例…'
    files.replaceChildren()
    try {
      const data = await api<Source>('/sample', undefined, 'GET', signal)
      if (signal.aborted) return
      source.textContent = data.files[data.main]
      for (const [name, text] of Object.entries(data.files)) {
        const tab = button(name, undefined, () => {
          for (const b of files.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b === tab))
          source.textContent = text
          source.scrollTop = 0
          if (name !== data.main) announce('write:sample-file')
        })
        tab.setAttribute('aria-pressed', String(name === data.main))
        files.append(tab)
      }
    } catch {
      if (signal.aborted) return
      source.textContent = '暂时无法读取示例源码。请检查 Write 后台。'
      files.append(button('重试', RefreshCw, load, true))
    }
  }
  async function check() {
    refresh.disabled = engine.disabled = start.disabled = true
    status.textContent = '正在检测本机编译器…'
    install.hidden = true
    const previous = engine.value
    engine.replaceChildren()
    try {
      const { engines: available } = await getCompilers(signal)
      if (signal.aborted) return
      for (const [id, name] of engines) if (available.includes(id)) engine.add(new Option(name, id))
      if (available.includes(previous)) engine.value = previous
      if (engine.length) {
        status.textContent = '已检测到 ' + engine.length + ' 个编译器。仅编译内置示例，不会创建项目。'
        engine.disabled = start.disabled = false
      } else {
        install.hidden = false
        engine.add(new Option('未安装', ''))
        status.textContent = '未检测到 LaTeX。安装 TinyTeX 后重启 YY 并重新检测。'
      }
    } catch (error) {
      if (!signal.aborted) status.textContent = (error as Error).message
    } finally { refresh.disabled = false }
  }
  async function build() {
    if (signal.aborted || start.disabled) return
    releasePdf?.()
    start.disabled = refresh.disabled = engine.disabled = true
    status.textContent = '正在本机编译示例…'
    placeholder('正在生成 PDF', '只编译示例中的两个 LaTeX 文件。')
    try {
      const response = await request('/sample/compile', { engine: engine.value }, 'POST', signal)
      if (!response.headers.get('content-type')?.includes('application/pdf')) throw Error('未收到 PDF，请检查 Write 服务。')
      const blob = await response.blob()
      if (signal.aborted) return
      const url = URL.createObjectURL(blob)
      const render = new AbortController()
      pdf.href = url
      pdf.hidden = false
      releasePdf = () => {
        render.abort()
        URL.revokeObjectURL(url)
        pdf.hidden = true
        pdf.removeAttribute('href')
        releasePdf = undefined
      }
      status.textContent = '编译通过，已生成 PDF。'
      announce('write:sample-compiled')
      try {
        const { paper, draw, release, size } = await import('./preview/paper')
        render.signal.throwIfAborted()
        const { pdf: doc, engine: renderer, sheets } = await paper(url, render.signal)
        render.signal.throwIfAborted()
        // Resize the PDF.js viewport and text layer together when the layout stacks.
        let width = 0, timer: number | undefined
        const observer = new ResizeObserver(([entry]) => {
          const next = Math.floor(entry.contentRect.width)
          if (render.signal.aborted || !next || next === width) return
          const delay = width ? 90 : 0
          width = next
          window.clearTimeout(timer)
          timer = window.setTimeout(() => {
            for (const sheet of sheets) {
              const scale = Math.min(1.6, width / sheet.width)
              release(sheet)
              size(sheet, scale)
              void draw(sheet, doc, renderer, scale)
            }
          }, delay)
        })
        render.signal.addEventListener('abort', () => {
          observer.disconnect()
          window.clearTimeout(timer)
          sheets.forEach(release)
        }, { once: true })
        page.replaceChildren(...sheets.map(sheet => sheet.element))
        observer.observe(page)
      } catch {
        if (!signal.aborted && !render.signal.aborted) placeholder('已生成 PDF', '浏览器暂时无法预览，请点击上方「下载 PDF」。')
      }
    } catch (error) {
      if (signal.aborted) return
      status.textContent = '编译未通过。'
      placeholder('未能生成 PDF', (error as Error).message)
    } finally {
      refresh.disabled = start.disabled = engine.disabled = false
    }
  }
  void load()
  void check()
}
