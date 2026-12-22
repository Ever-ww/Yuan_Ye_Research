import {
  ArrowUp, Bot, ChevronDown, Columns2, Download, Ellipsis, FileCode, FileText, FolderClosed, History,
  Languages, PanelLeft, Play, Quote, RefreshCw, Settings2, X,
} from 'lucide'
import { basicSetup } from 'codemirror'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { practiceLayer, type TourPractice } from '../../shared/tour'
import { api, button, div, el, icon, label, request, select } from './ui'
import { latexMode } from './editor'
import { createLibrary } from './library'
import { createPreview, getCompilers } from './preview'
import { engines, tinyTeX } from './settings'
import { messageList } from './writer-messages'
import fallbackPdf from './sample.pdf?url'
import './assistant.css'
import './sample.css'

type Source = { main: string; files: Record<string, string> }
const phrase = 'Sparse attention reduces the cost of processing long sequences.'

// Render the standard empty library, without loading personal projects or
// retaining any handlers. Replays may start during an import or in Trash.
function libraryView() {
  const template = div('ww-library')
  createLibrary(template, async () => {}, new Map())
  const sheet = template.cloneNode(true) as HTMLElement
  const actions = sheet.querySelector('.wl-actions')!
  const entry = div('ww-row', actions.querySelector<HTMLButtonElement>('.primary')!, actions.querySelector<HTMLButtonElement>('.wl-pick')!)
  for (const control of sheet.querySelectorAll<HTMLElement>('button,input,select,a')) {
    control.inert = true
  }
  entry.querySelectorAll('[data-guide]').forEach(el => el.removeAttribute('data-guide'))
  entry.dataset.guide = 'write-sample-start'
  actions.prepend(entry)
  return sheet
}

function exampleChat() {
  const log = div('wa-log'), transcript = div('wa-transcript', log)
  const messages = messageList(transcript, log, {
    supported: () => false, main: () => 'main.tex', reply() {}, async fork() {},
  })
  for (const [role, text] of [
    ['user', '帮我列出关于稀疏注意力的短文提纲。'],
    ['assistant', '可以从三个问题展开。\n\n1. **研究动机**　长序列为什么需要更多计算？\n2. **分块注意力**　把序列分成等长的块，统计块内的词元对。\n3. **结果分析**　用表格对比完整注意力与分块注意力的计算量，说明这一比较的局限。'],
  ] as const) messages.entry(role, text, { role, text, files: [] })
  const excerpt = el('span')
  const quoted = div('wa-quote', icon(Quote), excerpt, button('取消引用', X, () => { quoted.hidden = true }))
  quoted.hidden = true
  const input = el('textarea')
  input.rows = 1
  input.maxLength = 12000
  input.placeholder = '输入写作要求，或选中文字后点击「引用」…'
  input.setAttribute('aria-label', '输入写作要求')
  const send = button('示例不会发送消息', ArrowUp, undefined, false, 'wa-send')
  send.disabled = true
  const composer = div('wa-compose', quoted, input, div('wa-options', icon(Settings2), el('small', '', '示例对话')), send)
  composer.dataset.guide = 'write-sample-input'
  const bot = div('ww-assistant', div('wa-head', icon(Bot,22), el('strong', 'wa-title', '小编'),
    el('small', 'wa-state', '仅演示 · 不调用模型')), transcript, composer)
  return { bot, input, quoted, excerpt }
}

// A tour never constructs a project session. The editor has no autosave,
// and only an explicit click can compile the server's fixed teaching files.
export function practice(panel: HTMLElement, pause: () => void): TourPractice {
  const library = libraryView()
  const layer = practiceLayer(panel)
  const life = new AbortController()
  const { signal } = life
  const home = button('项目库', FolderClosed, pause, true)
  const sampleTab = div('ww-tab active', button('示例项目', FileText, undefined, true), button('关闭示例', X, pause))
  const tabs = div('ww-tabs', home, sampleTab)
  const views = div('ww-views', library)
  const root = div('ww ww-root', tabs, views)
  layer.append(root)
  layer.addEventListener('drop', e => e.preventDefault())
  layer.addEventListener('dragover', e => e.preventDefault())

  let sample: ReturnType<typeof editorView> | undefined
  return {
    show(id, stepSignal) {
      const start = id === 'start'
      home.classList.toggle('active', start)
      sampleTab.hidden = start
      library.hidden = !start
      if (sample) sample.project.hidden = start
      if (start) return
      sample ??= editorView(views, signal)
      sample.show(id, stepSignal)
    },
    dispose() {
      life.abort()
      sample?.destroy()
      layer.remove()
    },
  }
}

function editorView(views: HTMLElement, signal: AbortSignal) {
  const project = div('ww-project ww-sample')
  const status = el('span', '', '只读示例 · 预制 PDF')
  status.setAttribute('role', 'status')
  const draft = button('初稿模式', PanelLeft, () => layout(false), true)
  const refine = button('微调模式', Columns2, () => layout(true), true)
  refine.dataset.guide = 'write-sample-refine'
  const download = button('导出项目', Download, saveArchive)
  download.dataset.guide = 'write-download'
  const start = button('编译', Play, build, true, 'primary')
  start.dataset.guide = 'write-try-compile'
  start.disabled = true
  const engine = select('示例编译器', [])
  const refresh = button('重新检测编译环境', RefreshCw, check)
  const install = tinyTeX()
  const engineStatus = el('small')
  const options = div('ww-pop ww-build-options', label('编译器', engine), engineStatus, div('ww-row', refresh, install))
  const settings = button('编译设置', ChevronDown, () => menu(settings, options), false, 'primary')
  engine.dataset.guide = 'write-engine'
  settings.dataset.guide = 'write-sample-options'
  const history = button('版本历史', History)
  history.disabled = true
  const tools = div('ww-tools', div('ww-status', status), div('ww-mode', draft, refine),
    div('ww-row', history, download, div('ww-row ww-run', start, settings)))

  const fileTabs = div('ww-filetabs')
  const files = div('ww-files')
  const tree = div('ww-pop ww-tree', el('strong', '', '项目文件'), files)
  const list = button('项目文件', Ellipsis, () => menu(list, tree))
  list.dataset.guide = 'write-source-files'
  const host = div('ww-edit')
  const code = div('ww-code', div('ww-topline', fileTabs, list), host)
  const pdf = div('ww-pdf')
  const { bot, input, quoted, excerpt } = exampleChat()
  const grid = div('ww-grid', code, bot, pdf, div('ww-row-handle'), div('ww-col'))
  tree.hidden = options.hidden = true
  project.append(tools, grid, tree, options)
  views.append(project)
  let current = ''
  let activeStep: AbortSignal
  let selected = phrase
  let archive: string | undefined, compiled: string | undefined
  const editor = new EditorView({ parent: host })
  const preview = createPreview(pdf, null, {
    quote: ref => quote(ref.text), translate,
    source() {}, notify: text => { status.textContent = text },
  })
  pdf.querySelector<HTMLElement>('.wp-toolbar')!.dataset.guide = 'write-sample-toolbar'
  pdf.querySelector('a')!.dataset.guide = 'write-sample-pdf'
  const cite = button('引用', Quote, () => quote(sourceSelection()), true, 'ww-confirm')
  cite.dataset.guide = 'write-sample-quote'
  const selection = div('ww-row ws-select', cite, button('翻译', Languages, () => translate(sourceSelection()), true))
  const translation = el('span', 'ws-translation')
  translation.hidden = selection.hidden = true
  code.append(selection, translation)

  function layout(tuning: boolean) {
    preview.restore()
    project.dataset.mode = tuning ? 'refine' : 'draft'
    draft.classList.toggle('active', !tuning)
    refine.classList.toggle('active', tuning)
    draft.setAttribute('aria-pressed', String(!tuning))
    refine.setAttribute('aria-pressed', String(tuning))
  }
  function positionMenu(anchor: HTMLButtonElement, popup: HTMLElement) {
    const r = anchor.getBoundingClientRect()
    popup.style.top = Math.max(6, Math.min(r.bottom + 6, innerHeight - popup.offsetHeight - 6)) + 'px'
    popup.style.right = Math.max(6, innerWidth - r.right) + 'px'
  }
  function menu(anchor?: HTMLButtonElement, popup?: HTMLElement) {
    const expand = popup?.hidden === true
    for (const [control, view] of [[list, tree], [settings, options]] as const) {
      view.hidden = !expand || popup !== view
      control.setAttribute('aria-expanded', String(!view.hidden))
    }
    if (!anchor || !popup || !expand) return
    positionMenu(anchor, popup)
  }
  // The standard mobile workspace stacks the three panes vertically.
  // Keep the relevant pane in reach even when rotating mid-tutorial.
  function revealPane() {
    if (!project.clientWidth || activeStep?.aborted) return
    if (project.clientWidth <= 700) {
      const pane = current === 'compile' ? pdf : current === 'source' ? code : null
      grid.scrollTop = pane ? grid.scrollTop + pane.getBoundingClientRect().top - grid.getBoundingClientRect().top : 0
    }
    if (!tree.hidden) positionMenu(list, tree)
    if (!options.hidden) positionMenu(settings, options)
  }
  const resize = new ResizeObserver(revealPane)
  resize.observe(grid)
  project.addEventListener('pointerdown', event => {
    if (!(event.target as Element).closest('.ww-pop') && !settings.contains(event.target as Node) && !list.contains(event.target as Node)) menu()
  })
  function announce(name: string, step = activeStep) {
    if (!step.aborted && !signal.aborted) project.dispatchEvent(new CustomEvent('write:' + name, { bubbles: true }))
  }
  function sourceSelection() {
    const { from, to } = editor.state.selection.main
    return editor.state.sliceDoc(from, to).trim() || phrase
  }
  function quote(text: string) {
    selected = text
    excerpt.textContent = selected
    quoted.hidden = false
    translation.hidden = true
    announce('sample-quoted')
  }
  function translate(text: string) {
    translation.textContent = phrase.includes(text)
      ? '示例译文　稀疏注意力降低了处理长序列的成本。'
      : '示例只提供摘要第一句的译文，不会连接翻译服务。'
    translation.hidden = false
  }

  let source: Source | undefined
  function open(path: string) {
    if (!source) return
    const doc = source.files[path]
    editor.setState(EditorState.create({ doc, extensions: [
      basicSetup, latexMode, EditorState.readOnly.of(true),
      EditorView.contentAttributes.of({ 'aria-label': '示例 LaTeX 源码' }),
    ] }))
    for (const tab of fileTabs.querySelectorAll('.ww-tab')) tab.classList.toggle('active', tab.firstElementChild?.getAttribute('title') === path)
    for (const file of files.querySelectorAll('button')) file.classList.toggle('active', file.title === path)
  }
  function highlight() {
    const at = editor.state.doc.toString().indexOf(phrase)
    if (at >= 0) editor.dispatch({ selection: { anchor: at, head: at + phrase.length }, scrollIntoView: true })
  }
  async function load() {
    try {
      const data = await api<Source>('/sample', undefined, 'GET', signal)
      if (signal.aborted) return
      source = data
      fileTabs.replaceChildren()
      files.replaceChildren()
      for (const path of Object.keys(data.files)) {
        const choose = () => {
          menu()
          open(path)
          if (path !== data.main) announce('sample-file')
        }
        const tab = button(path.split('/').at(-1)!, undefined, choose)
        tab.title = path
        fileTabs.append(div('ww-tab', tab))
        const file = button(path, FileCode, choose)
        file.append(el('span', '', path))
        if (path === data.main) file.append(el('small', '', '主文件'))
        else file.dataset.guide = 'write-sample-tree'
        files.append(file)
      }
      open(data.main)
      if (current === 'quote' || current === 'compose') highlight()
    } catch {
      if (!signal.aborted) fileTabs.replaceChildren(button('重试读取示例', RefreshCw, load, true))
    }
  }
  async function check() {
    refresh.disabled = engine.disabled = start.disabled = true
    engineStatus.textContent = '正在检测本机编译器…'
    install.hidden = true
    const previous = engine.value
    engine.replaceChildren()
    try {
      const { engines: available } = await getCompilers(signal)
      if (signal.aborted) return
      for (const [id, name] of engines) if (available.includes(id)) engine.add(new Option(name, id))
      if (available.includes(previous)) engine.value = previous
      if (engine.length) {
        engineStatus.textContent = '只在临时目录编译示例，不创建项目。'
        engine.disabled = start.disabled = false
      } else {
        engine.add(new Option('未安装', ''))
        install.hidden = false
        engineStatus.textContent = '未检测到 LaTeX。可直接查看预制 PDF。'
      }
    } catch {
      if (!signal.aborted) engineStatus.textContent = '无法检测编译器，请稍后重试。'
    } finally { refresh.disabled = false }
  }
  async function build() {
    if (signal.aborted || start.disabled) return
    const step = activeStep
    menu()
    start.disabled = refresh.disabled = engine.disabled = true
    start.lastChild!.textContent = '编译中'
    status.textContent = '正在本机编译示例…'
    try {
      const response = await request('/sample/compile', { engine: engine.value }, 'POST', signal)
      if (!response.headers.get('content-type')?.includes('application/pdf')) throw Error('未收到 PDF，请检查 Write 服务。')
      const blob = await response.blob()
      if (signal.aborted) return
      if (compiled) URL.revokeObjectURL(compiled)
      compiled = URL.createObjectURL(blob)
      status.textContent = '编译成功'
      void preview.sample(compiled)
      announce('sample-compiled', step)
    } catch (error) {
      if (!signal.aborted) status.textContent = '示例编译失败，保留现有预览。' + (error as Error).message
    } finally {
      start.disabled = refresh.disabled = engine.disabled = false
      start.lastChild!.textContent = '编译'
      status.title = status.textContent ?? ''
    }
  }
  async function saveArchive() {
    const step = activeStep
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
      announce('downloaded', step)
    } catch {
      if (!signal.aborted) status.textContent = '无法下载示例 ZIP，请稍后重试。'
    } finally { download.disabled = false }
  }
  void load()
  void check()
  void preview.sample(fallbackPdf)
  return {
    project,
    show(step: string, next: AbortSignal) {
      current = step
      activeStep = next
      menu()
      translation.hidden = true
      const tune = step === 'quote' || step === 'compose'
      draft.disabled = tune
      layout(tune)
      selection.hidden = step !== 'quote'
      if (tune) {
        if (source) open(source.main)
        highlight()
      }
      quoted.hidden = step !== 'compose'
      if (step === 'compose') {
        excerpt.textContent = selected
        if (!input.value) input.value = '请把这句话改得更简洁，保留原意和学术语气。'
      }
      revealPane()
    },
    destroy() {
      resize.disconnect()
      editor.destroy()
      preview.destroy()
      if (archive) URL.revokeObjectURL(archive)
      if (compiled) URL.revokeObjectURL(compiled)
    },
  }
}
