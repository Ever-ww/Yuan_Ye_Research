import type { PDFDocumentProxy, PDFPageProxy, RenderTask, TextLayer } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'

type Engine = typeof import('pdfjs-dist/legacy/build/pdf.mjs')
export interface Sheet {
  element: HTMLElement
  number: number
  width: number
  height: number
  job?: AbortController
  active?: boolean
  highlight?: string
}

export async function paper(url: string, signal: AbortSignal) {
  const engine = await import('pdfjs-dist/legacy/build/pdf.mjs')
  signal.throwIfAborted()
  engine.GlobalWorkerOptions.workerSrc = workerUrl
  const resource = (name: string) => new URL('/pdfjs/' + name + '/', location.origin).href
  const task = engine.getDocument({
    url, cMapUrl: resource('cmaps'), cMapPacked: true, standardFontDataUrl: resource('standard_fonts'),
    iccUrl: resource('iccs'), wasmUrl: resource('wasm'), disableWorkerRendering: true,
  })
  // A cancelled PDF.js load need not settle its own promise.
  const aborted = new Promise<never>((_, reject) => signal.addEventListener('abort', () => {
    reject(signal.reason)
    void task.destroy().catch(() => {})
  }, { once: true }))
  const pdf = await Promise.race([task.promise, aborted])
  const first = await Promise.race([pdf.getPage(1), aborted])
  const { width, height } = first.getViewport({ scale: 1 })
  const sheets: Sheet[] = Array.from({ length: pdf.numPages }, (_, i) => {
    const element = document.createElement('div')
    element.className = 'wp-sheet'
    element.dataset.page = String(i + 1)
    return { number: i + 1, element, width, height }
  })
  return { engine, pdf, sheets }
}

export function release(sheet: Sheet) {
  sheet.job?.abort()
  sheet.job = undefined
  sheet.element.replaceChildren()
}

export function size(sheet: Sheet, scale: number) {
  sheet.element.dataset.scale = String(scale)
  sheet.element.style.width = sheet.width * scale + 'px'
  sheet.element.style.height = sheet.height * scale + 'px'
}

export async function draw(sheet: Sheet, pdf: PDFDocumentProxy, engine: Engine, scale: number) {
  if (sheet.job) return
  const job = sheet.job = new AbortController()
  const canvas = document.createElement('canvas')
  let page: PDFPageProxy | undefined, render: RenderTask | undefined, layer: TextLayer | undefined
  job.signal.addEventListener('abort', () => {
    render?.cancel()
    layer?.cancel()
    page?.cleanup()
    canvas.width = canvas.height = 0
  }, { once: true })
  try {
    page = await pdf.getPage(sheet.number)
    if (job.signal.aborted) return
    const viewport = page.getViewport({ scale })
    const { width, height } = viewport
    sheet.width = width / scale
    sheet.height = height / scale
    size(sheet, scale)
    const ratio = Math.min(devicePixelRatio, 2, Math.sqrt(10_000_000 / (width * height)), 8192 / Math.max(width, height))
    canvas.width = Math.ceil(width * ratio)
    canvas.height = Math.ceil(height * ratio)
    render = page.render({ canvas, viewport, transform: [ratio, 0, 0, ratio, 0, 0] })
    await render.promise
    if (job.signal.aborted) return
    render = undefined
    sheet.element.prepend(canvas)
    const container = document.createElement('div')
    container.className = 'wp-text'
    container.style.setProperty('--total-scale-factor', String(viewport.scale * viewport.userUnit))
    const textContentSource = await page.getTextContent()
    if (job.signal.aborted) return
    container.lang = textContentSource.lang = textContentSource.lang || 'und'
    layer = new engine.TextLayer({ container, viewport, textContentSource })
    await layer.render()
    if (job.signal.aborted) return
    sheet.element.append(container)
    if (sheet.highlight) highlight(sheet, sheet.highlight)
  } catch {
    if (job.signal.aborted) return
    const notice = document.createElement('span')
    notice.className = 'wp-error'
    notice.textContent = canvas.isConnected ? '无法读取本页的文字层。' : '无法显示这一页。'
    sheet.element.append(notice)
  }
}

const normalize = (s: string) => s.normalize('NFKC').replace(/[\s\u00ad]/g, '')
// Without a separate SyncTeX binary, e.g. a standalone Tectonic install,
// locate only unique textual matches instead of guessing at repeated text.
export async function findText(pdf: PDFDocumentProxy, text: string, signal: AbortSignal) {
  const key = normalize(text)
  if (!key) return
  let matched = 0
  for (let n = 1; n <= pdf.numPages; n++) {
    signal.throwIfAborted()
    const page = await pdf.getPage(n)
    const content = await page.getTextContent()
    const flat = normalize(content.items.map(item => 'str' in item ? item.str : '').join(''))
    const hit = flat.indexOf(key)
    if (hit >= 0) {
      if (matched || flat.indexOf(key, hit + 1) >= 0) return
      matched = n
    }
  }
  if (matched) return { page: matched, key }
}

export function highlight(sheet: Sheet, key: string) {
  const spans = Array.from(sheet.element.querySelectorAll<HTMLElement>('.wp-text span'))
  if (!spans.length) {
    sheet.highlight = key
    return
  }
  sheet.highlight = undefined
  const parts = spans.map(span => normalize(span.textContent || ''))
  const start = parts.join('').indexOf(key)
  if (start < 0) return
  let offset = 0, first = true
  spans.forEach((span, index) => {
    if (offset < start + key.length && offset + parts[index].length > start) {
      span.classList.add('wp-flash')
      if (first) span.scrollIntoView({ block: 'center', inline: 'nearest' })
      first = false
    }
    offset += parts[index].length
  })
}
