import {
  ArrowLeft, BookOpen, ChevronDown, ChevronRight, ChevronsLeft, Clock3, Ellipsis,
  FileText, FileSearch, Folder, FolderInput, FolderOpen, FolderPlus, Layers, LayoutGrid,
  List, PanelLeftOpen, PanelRight, Pencil, RotateCcw, Search, Star, Trash2, Upload, X,
  createElement,
} from 'lucide'
import { api, sameNote, type Item } from './api'
import { noteParts, noteTask } from './enrichment-dialog'
import { createRatingPanel } from './rating-panel'
import { paperCompletion } from './paper-completion'
import { autoSummary } from './auto-summary'
import { badges, defaultMetrics, impact, metricName, updateRatingFilter, type Rating } from './ratings'
import { thumbnail } from './reader'
import './library.css'

type Icon = Parameters<typeof createElement>[0]
const locations = { all: '全部文献', recent: '最近阅读', favorite: '已收藏', trash: '回收站' }
type Location = keyof typeof locations
const names = new Intl.Collator('zh-CN', { numeric: true })
const day = new Intl.DateTimeFormat('zh-CN')
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })

function element<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
  const node = document.createElement(tag)
  node.className = cls
  node.textContent = text
  return node
}

function icon(glyph: Icon) {
  const svg = createElement(glyph)
  svg.setAttribute('aria-hidden', 'true')
  return svg
}

function button(label: string, glyph: Icon | null, action: () => void, cls = '') {
  const btn = element('button', cls)
  btn.type = 'button'
  btn.title = label
  btn.setAttribute('aria-label', label)
  if (glyph) btn.append(icon(glyph))
  if (!btn.classList.contains('rl-icon')) btn.append(element('span', '', label))
  btn.onclick = action
  return btn
}

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`
}

function date(iso: string) {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return '—'
  const now = new Date()
  const hhmm = clock.format(at)
  if (at.toDateString() === now.toDateString()) return '今天 ' + hhmm
  now.setDate(now.getDate() - 1)
  return (at.toDateString() === now.toDateString() ? '昨天' : day.format(at)) + ' ' + hhmm
}

export function createLibrary(container: HTMLElement, open: (item: Item) => void, changed: (items: Item[]) => void) {
  const lifetime = new AbortController()
  const { signal } = lifetime
  let version = 0
  let preview: AbortController | undefined
  let cover: { id: string; node: HTMLElement } | undefined
  let items: Item[] = []
  let byId = new Map<string, Item>()
  const children = new Map<string | null, Item[]>()
  const expanded = new Set<string>()
  let location: Location = 'all'
  let directory: string | null = null
  let selection: string | null = null
  let grid = false
  let collapsed = false
  let busy = false
  let loaded = false
  let unavailable = false
  const get = (id: string | null) => id ? byId.get(id) : undefined
  const parent = (item: Item) => get(item.parentId)
  function ancestors(item?: Item) {
    const path: Item[] = []
    for (let node = item; node; node = parent(node)) path.unshift(node)
    return path
  }

  const root = element('div', 'rl-library')
  const nav = element('nav', 'rl-nav')
  nav.setAttribute('aria-label', '文献目录')
  const tree = element('div', 'rl-tree')
  const main = element('div', 'rl-main')
  const path = element('div', 'rl-path')
  const searchBox = element('label', 'rl-search')
  const search = element('input')
  search.type = 'search'
  search.placeholder = '搜索文献'
  search.setAttribute('aria-label', '搜索文献')
  searchBox.append(icon(Search), search)
  const tools = element('div', 'rl-tools')
  const message = element('div', 'rl-message')
  message.setAttribute('role', 'status')
  message.hidden = true
  const listing = element('div', 'rl-list')
  listing.setAttribute('role', 'listbox')
  listing.setAttribute('aria-label', '文献列表')
  const empty = element('div', 'rl-empty')
  const footer = element('div', 'rl-footer')
  const count = element('span')
  const auto = autoSummary(root, signal, () => items, async () => !busy && libraryVisible && refresh(true))
  footer.append(count, auto.control)
  const info = element('aside', 'rl-details')
  const menu = element('div', 'rl-menu')
  menu.setAttribute('role', 'menu')
  menu.hidden = true
  const dialog = element('dialog', 'rl-dialog')
  const picker = element('input')
  picker.type = 'file'
  picker.multiple = true
  picker.accept = '.pdf,application/pdf'
  picker.hidden = true

  function setNav(show: boolean) {
    root.classList.toggle('rl-show-nav', show)
    root.classList.toggle('rl-hide-nav', !show)
  }

  function setDetails(show: boolean) {
    collapsed = !show
    root.classList.toggle('rl-show-details', show)
    displayDetails()
  }

  const showNav = button('展开文献目录', PanelLeftOpen, () => setNav(true), 'rl-icon rl-open-nav')
  const showDetails = button('显示详情', PanelRight, () => setDetails(true), 'rl-open-details')
  const hideDetails = button('收起详情', X, () => setDetails(false), 'rl-icon')
  const navHeader = element('div', 'rl-header')
  navHeader.append(element('h2', '', '文献库'), button('收起文献目录', ChevronsLeft, () => setNav(false), 'rl-icon'))
  const locationButton = (key: Location, glyph: Icon) =>
    button(locations[key], glyph, () => navigate(key), 'rl-location')
  const locationsNav = {
    all: locationButton('all', Layers), recent: locationButton('recent', Clock3),
    favorite: locationButton('favorite', Star), trash: locationButton('trash', Trash2),
  }
  const folderHeader = element('div', 'rl-folders')
  const rootFolder = button('新建根文件夹', FolderPlus, () => edit('create', undefined, null), 'rl-icon')
  folderHeader.append(element('h3', '', '文件夹'), rootFolder)
  nav.append(navHeader, locationsNav.all, locationsNav.recent, locationsNav.favorite, folderHeader, tree, locationsNav.trash)

  const header = element('div', 'rl-header')
  header.append(showNav, path, searchBox, showDetails)
  const uploadButton = button('上传文件', Upload, () => picker.click(), 'rl-primary')
  uploadButton.dataset.guide = 'read-upload'
  locationsNav.all.dataset.guide = 'read-all'
  showNav.dataset.guide = 'read-open-nav'
  listing.dataset.guide = 'read-rows'
  menu.dataset.guide = 'read-file-menu'
  nav.dataset.guide = 'read-folders'
  const folderButton = button('新建文件夹', FolderPlus, () => edit('create'))
  folderButton.dataset.guide = 'read-new-folder'
  const removeButton = button('删除', Trash2, () => edit('delete', get(selection)))
  const restoreButton = button('恢复', RotateCcw, () => restore(get(selection)))
  const listButton = button('列表视图', List, () => switchView(false), 'rl-icon')
  const gridButton = button('网格视图', LayoutGrid, () => switchView(true), 'rl-icon')
  const views = element('div', 'rl-views')
  views.append(listButton, gridButton)
  const filter = element('select', 'rl-rating-filter')
  filter.setAttribute('aria-label', '按期刊评级筛选或排序')
  filter.onchange = () => { listing.scrollTop = 0; render() }
  const ratings = createRatingPanel(signal, get, publishRating, async () => { await refresh() })
  const completion = paperCompletion(root, signal, get, ratings, publishMetadata)
  const batch = button('批量补全', FileSearch, () => completion.open(batchPapers()))
  function batchPapers() {
    const candidates = location === 'all' && !search.value.trim() && !filter.value
      ? items.filter(item => !directory || ancestors(parent(item)).some(folder => folder.id === directory))
      : matchingItems()
    return candidates.filter(item => item.kind === 'pdf' && !item.deleted)
  }
  tools.append(uploadButton, folderButton, batch, removeButton, restoreButton, filter, views)
  const headings = element('div', 'rl-headings')
  for (const title of ['文献名称', '大小', '修改时间']) headings.append(element('span', '', title))
  main.append(header, tools, message, headings, listing, empty, footer)
  root.append(nav, main, info, menu, dialog, picker)
  container.append(root)

  function navigate(next: Location, id: string | null = null) {
    location = next
    directory = id
    selection = null
    search.value = ''
    filter.value = ''
    for (const folder of ancestors(get(id))) expanded.add(folder.id)
    root.classList.remove('rl-show-nav', 'rl-show-details')
    listing.scrollTop = 0
    render()
  }

  function renderNavigation() {
    for (const [key, btn] of Object.entries(locationsNav)) {
      if (!directory && location === key) btn.setAttribute('aria-current', 'location')
      else btn.removeAttribute('aria-current')
    }
    tree.replaceChildren()
    function branch(id: string | null, depth: number) {
      for (const folder of children.get(id) ?? []) {
        if (folder.kind !== 'folder' || folder.deleted) continue
        const row = element('div', 'rl-branch')
        row.style.paddingInlineStart = `${Math.min(depth, 4) * 14}px`
        const hasChildren = children.get(folder.id)?.some(item => item.kind === 'folder' && !item.deleted)
        const visible = expanded.has(folder.id)
        if (hasChildren) {
          const toggle = button(`${visible ? '收起' : '展开'} ${folder.name}`, visible ? ChevronDown : ChevronRight, () => {
            if (visible) expanded.delete(folder.id)
            else expanded.add(folder.id)
            renderNavigation()
            tree.querySelector<HTMLButtonElement>(`[data-folder="${CSS.escape(folder.id)}"]`)?.focus()
          }, 'rl-icon')
          toggle.setAttribute('aria-expanded', String(visible))
          toggle.dataset.folder = folder.id
          row.append(toggle)
        } else row.append(element('span'))
        const link = button(folder.name, folder.id === directory ? FolderOpen : Folder, () => navigate('all', folder.id))
        if (folder.id === directory) link.setAttribute('aria-current', 'location')
        link.oncontextmenu = event => contextMenu(event, folder, link)
        row.append(link)
        tree.append(row)
        if (hasChildren && visible) branch(folder.id, depth + 1)
      }
    }
    branch(null, 0)
    path.replaceChildren()
    if (!directory) path.append(element('h2', '', locations[location]))
    else {
      const up = button('上级目录', ArrowLeft, () => navigate('all', get(directory)?.parentId), 'rl-icon')
      path.append(up, button('文献库', null, () => navigate('all')))
      for (const dir of ancestors(get(directory))) {
        path.append(element('span', '', '/'), dir.id === directory ? element('h2', '', dir.name)
          : button(dir.name, null, () => navigate('all', dir.id)))
      }
      path.title = ancestors(get(directory)).map(item => item.name).join(' / ')
      path.scrollLeft = path.scrollWidth
    }
    if (!directory) path.removeAttribute('title')
  }

  function matchingItems() {
    const query = search.value.trim().toLowerCase()
    const mode = filter.value
    const result = items.filter(item => {
      if (location === 'trash') {
        if (!item.deleted || parent(item)?.deleted) return false
      } else if (item.deleted) return false
      if (location === 'recent' && !item.recent) return false
      if (location === 'favorite' && !item.favorite) return false
      if (location === 'all' && item.parentId !== directory) {
        if ((!query && !mode) || directory && !ancestors(parent(item)).some(entry => entry.id === directory)) return false
      }
      const { metrics = [], publication, doi } = item.rating ?? {}
      if (mode && item.kind !== 'pdf') return false
      if (mode === 'rated' && !metrics.length || mode === 'missing' && metrics.length) return false
      if (mode && !['impact', 'rated', 'missing'].includes(mode) && !metrics.some(m => metricName(m) === mode)) return false
      return !query || [item.name, item.title, item.author, publication, doi, ...metrics.map(metricName)]
        .some(field => field?.toLowerCase().includes(query))
    })
    if (mode === 'impact') result.sort((a, b) => impact(b.rating) - impact(a.rating))
    else if (location === 'recent') result.sort((a, b) => Date.parse(b.recent!) - Date.parse(a.recent!))
    return result
  }

  function captionInfo(item: Item, caption: Element) {
    caption.querySelector('.rl-publication')?.remove()
    caption.querySelector('.rl-summary-preview')?.remove()
    const data = item.rating
    const line = element('span', 'rl-publication')
    if (data?.publication) {
      const venue = element('span', 'rl-venue-name', [data.publication, item.year].filter(Boolean).join(' · '))
      venue.title = venue.textContent!
      line.append(venue)
    }
    if (data?.metrics?.length) {
      const list = badges(data, data.selectedMetrics ?? defaultMetrics)
      if (list.childElementCount) line.append(list)
    }
    if (!item.deleted && item.noteState && item.noteState !== 'done') {
      const status = element('span', 'rl-note-state', item.noteState === 'waiting' ? '等待小记' :
        item.noteState === 'running' ? '小记分析中' : '小记待核对')
      status.title = completion.status(item)
      line.append(status)
    } else if (!item.deleted && item.noteMissing) {
      const status = element('span', 'rl-note-state', '待补' + noteParts[item.noteMissing])
      status.title = '在「补全论文信息」中勾选小记并确认后补全'
      line.append(status)
    }
    if (!item.deleted && item.citationCount) {
      const status = element('span', 'rl-note-state', item.citationCount + ' 条引用')
      status.title = '在 Note 的「引用」目录查看'
      line.append(status)
    }
    if (line.childElementCount) caption.append(line)
    const summary = item.noteAbstract || item.abstract
    if (summary && !item.deleted) {
      const prefix = item.noteAbstract ? '小记摘要 · ' : '摘要 · '
      const text = summary.slice(0, 160).replace(/\s+/g, ' ').trim()
      caption.append(element('span', 'rl-summary-preview', prefix + text + (summary.length > 160 ? '…' : '')))
    }
  }

  function publishMetadata(item: Item) {
    trackTask(item)
    completion.sync()
    if (filter.value || search.value.trim()) {
      render()
      changed(items)
      return
    }
    const caption = listing.querySelector(`[data-id="${CSS.escape(item.id)}"] .rl-caption`)
    if (caption) captionInfo(item, caption)
    updateFilters()
    if (selection === item.id && !info.hidden) {
      const scroll = info.querySelector('.rl-info')?.scrollTop ?? 0
      displayDetails()
      info.querySelector('.rl-info')?.scrollTo(0, scroll)
    }
    changed(items)
  }

  function publishRating(id: string, data: Rating) {
    const venueKey = (name?: string) => name?.normalize('NFKC').toLowerCase()
    for (const item of items) {
      if (item.deleted || item.kind !== 'pdf') continue
      if (item.id === id) item.rating = data
      else if (item.rating?.publication && venueKey(item.rating.publication) === venueKey(data.publication)) {
        Object.assign(item.rating, { metrics: data.metrics, checked: data.checked, stale: false })
      } else continue
      // Preserve focus and the double-click target while a background request finishes.
      const caption = listing.querySelector(`[data-id="${CSS.escape(item.id)}"] .rl-caption`)
      if (caption) captionInfo(item, caption)
    }
    updateFilters()
    if (filter.value || search.value.trim()) render()
    else if (selection && selection !== id && get(selection)?.rating?.publication === data.publication) ratings.select(selection)
  }

  function updateFilters() {
    const all = items.flatMap(item => !item.deleted && item.rating?.configured ? [item.rating] : [])
    updateRatingFilter(filter, all)
    filter.hidden = !all.length || location === 'trash'
  }

  function activate(item: Item) {
    if (item.deleted) return
    if (item.kind === 'folder') navigate('all', item.id)
    else open(item)
  }

  function select(item: Item, row: HTMLElement) {
    if (selection !== item.id) {
      const previous = listing.querySelector<HTMLElement>('[tabindex="0"]')
      if (previous) {
        previous.setAttribute('aria-selected', 'false')
        previous.tabIndex = -1
      }
      selection = item.id
      row.tabIndex = 0
      row.setAttribute('aria-selected', 'true')
      displayDetails()
      updateActions()
    }
    row.focus({ preventScroll: true })
  }

  function fileRow(item: Item, index: number) {
    const row = element('div', 'rl-item')
    row.dataset.id = item.id
    row.tabIndex = item.id === selection || !selection && index === 0 ? 0 : -1
    row.setAttribute('role', 'option')
    row.setAttribute('aria-label', item.name)
    row.setAttribute('aria-selected', String(item.id === selection))
    row.title = [...ancestors(parent(item)).map(folder => folder.name), item.name].join(' / ')
    const name = element('span', `rl-name rl-${item.kind}`)
    const caption = element('span', 'rl-caption')
    caption.append(element('span', '', item.name))
    if (item.kind === 'pdf') captionInfo(item, caption)
    name.append(icon(item.kind === 'pdf' ? FileText : Folder), caption)
    if (item.favorite) name.append(icon(Star))
    const more = element('span', 'rl-more')
    more.title = '更多操作'
    more.append(icon(Ellipsis))
    const modified = element('time', '', date(item.modified))
    modified.dateTime = item.modified
    row.append(name, element('span', '', item.kind === 'pdf' ? size(item.size) : '—'), modified, more)
    row.onclick = event => {
      select(item, row)
      if (more.contains(event.target as Node)) contextMenu(event, item, row)
    }
    row.ondblclick = event => { if (!more.contains(event.target as Node)) activate(item) }
    row.oncontextmenu = event => { select(item, row); contextMenu(event, item, row) }
    row.onkeydown = event => {
      if (event.key === 'Enter') { select(item, row); activate(item) }
      else if (event.key === ' ') { event.preventDefault(); select(item, row) }
      else if (event.key === 'F2' && !item.deleted) edit('rename', item)
      else if (event.key === 'Delete' && !item.deleted) edit('delete', item)
      else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const next = event.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling
        if (next instanceof HTMLElement) { next.focus(); next.click() }
      }
    }
    return row
  }

  function updateActions() {
    const trash = location === 'trash'
    uploadButton.hidden = folderButton.hidden = removeButton.hidden = trash
    batch.hidden = trash
    batch.disabled = !loaded || busy || !batchPapers().length
    restoreButton.hidden = !trash
    folderButton.disabled = rootFolder.disabled = uploadButton.disabled = !loaded || busy
    removeButton.disabled = restoreButton.disabled = !selection || busy
    count.textContent = `${listing.childElementCount} 项` + (selection ? '　·　已选中 1 项' : '')
  }

  function switchView(asGrid: boolean) {
    grid = asGrid
    listButton.setAttribute('aria-pressed', String(!grid))
    gridButton.setAttribute('aria-pressed', String(grid))
    listing.classList.toggle('rl-grid', grid)
    headings.hidden = grid || listing.hidden
    listing.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }

  function render() {
    if (directory && (!get(directory) || get(directory)?.deleted)) directory = null
    renderNavigation()
    updateFilters()
    const shown = matchingItems()
    headings.hidden = grid || !shown.length
    if (!shown.some(item => item.id === selection)) selection = null
    listing.replaceChildren(...shown.map(fileRow))
    listing.hidden = shown.length === 0
    empty.hidden = !listing.hidden
    if (!empty.hidden) {
      const title = unavailable ? '文献库暂时不可用' : !loaded ? '正在打开文献库…' : search.value.trim() || filter.value ? '没有匹配的文献' :
        location === 'trash' ? '回收站为空' : location === 'favorite' ? '还没有收藏' :
        location === 'recent' ? '还没有阅读记录' : directory ? '这个文件夹是空的' : '还没有文献'
      empty.replaceChildren(icon(location === 'trash' ? Trash2 : FolderOpen), element('strong', '', title))
      if (loaded && location === 'all' && !search.value.trim() && !filter.value) {
        empty.append(element('span', '', '拖入 PDF 或点击「上传文件」添加文献'))
      }
    }
    updateActions()
    displayDetails()
  }

  // Keep a batch visible without reloading the library. Poll a few pending
  // rows at a time, rotating the queue so a slow paper cannot starve others.
  const tracking = new Set<string>()
  const recentImports = new Map<string, number>()
  let progressTimer = 0
  function trackTask(item: Item) {
    if (item.noteState || item.noteMissing || item.deleted || (recentImports.get(item.id) ?? 0) <= Date.now()) recentImports.delete(item.id)
    if (!item.deleted && (item.noteState === 'waiting' || item.noteState === 'running' ||
        recentImports.has(item.id))) tracking.add(item.id)
    else tracking.delete(item.id)
    scheduleProgress()
  }
  function scheduleProgress() {
    if (progressTimer || !tracking.size || signal.aborted || document.hidden || !root.getClientRects().length) return
    progressTimer = window.setTimeout(async () => {
      const ids = Array.from(tracking).slice(0, 4)
      if (!document.hidden && root.getClientRects().length) await Promise.all(ids.map(async id => {
        tracking.delete(id)
        const item = get(id)
        if (!item || item.deleted) return
        try {
          const prior = { ...item }
          const next = await api.metadata(id, signal)
          if (signal.aborted || get(id) !== item || next.id !== id || !sameNote(prior, item)) return
          if (!sameNote(next, item)) {
            Object.assign(item, next, { noteMissing: next.noteMissing })
            publishMetadata(item)
          } else trackTask(item)
        } catch { /* Don't wake a stopped worker. A refresh resumes tracking. */ }
      }))
      progressTimer = 0
      scheduleProgress()
    }, 3000)
  }

  // Watch an individual paper even if the automatic subscription hasn't
  // picked it up yet. Active tasks are already covered by the batch monitor.
  let metadataRequest: AbortController | undefined
  let libraryVisible = false
  let wasVisible = false
  let metadataTimer = 0
  function watchMetadata() {
    scheduleProgress()
    metadataRequest?.abort()
    window.clearTimeout(metadataTimer)
    const item = get(selection)
    completion.observe(libraryVisible && !document.hidden && item?.kind === 'pdf' ? item : undefined)
    if (signal.aborted || !libraryVisible || document.hidden ||
        item?.kind !== 'pdf' || item.deleted || item.noteMissing || item.noteState === 'done' || tracking.has(item.id) ||
        (item.abstract && !item.noteState && item.title && item.author && item.year)) return
    const controller = metadataRequest = new AbortController()
    let delay = 1500
    const read = async () => {
      try {
        const next = await api.metadata(item.id, controller.signal)
        if (controller.signal.aborted || next.id !== item.id || item !== get(selection)) return
        if (next.abstract !== item.abstract || next.title !== item.title || next.author !== item.author ||
            next.year !== item.year || !sameNote(next, item)) {
          Object.assign(item, next, { noteMissing: next.noteMissing })
          publishMetadata(item)
          return
        }
        delay = Math.min(delay * 2, 30000)
        metadataTimer = window.setTimeout(read, delay)
      } catch { /* A stopped worker must not be awakened by retries. */ }
    }
    metadataTimer = window.setTimeout(read, delay)
  }
  // A narrow desktop window hides the details pane, but the selected row
  // still needs metadata. Re-read it after returning from the tray or a PDF.
  function visibility() {
    const visible = !document.hidden && !!root.getClientRects().length
    if (visible === libraryVisible) return
    libraryVisible = visible
    auto.visibility(visible)
    ratings.visibility(visible)
    watchMetadata()
    if (visible && wasVisible && loaded && !busy) void refresh(true)
    if (visible) wasVisible = true
  }
  const libraryObserver = new IntersectionObserver(visibility)
  libraryObserver.observe(root)
  document.addEventListener('visibilitychange', visibility, { signal })

  function noteDetails(item: Item, body: Element) {
    const actions = body.querySelector('.rl-complete')
    if (actions) {
      actions.querySelectorAll(':scope > span').forEach(node => node.remove())
      if (item.noteMissing && noteTask(item)) {
        actions.append(element('span', '', '已在 Note 删除' + noteParts[item.noteMissing] +
          '。如需补全，请勾选「请小记整理论文」并确认。'))
      } else {
        const status = completion.status(item)
        if (status) actions.append(element('span', '', status))
      }
      if (item.citationCount != null)
        actions.append(element('span', '', item.citationCount + ' 条引用，可在 Note 的「引用」目录查看。'))
      else if (item.noteState === 'done' && !item.noteMissing)
        actions.append(element('span', '', '可在「补全论文信息」中勾选小记补充引用。'))
    }
    const abstracts = body.querySelector('.rl-abstracts')!
    abstracts.replaceChildren()
    if (item.noteAbstract) abstracts.append(element('h3', '', '小记摘要'), element('p', 'rl-abstract', item.noteAbstract))
    abstracts.append(element('h3', '', item.noteAbstract ? '原摘要' : '摘要'), element('p', 'rl-abstract', item.abstract ||
      (item.inspected && !item.deleted ? '未提取到摘要，可在「补全论文信息」中请小记整理。' : '暂无')))
  }

  // Keep the grid geometry stable between the two clicks of a double-click.
  function displayDetails() {
    const item = get(selection)
    info.hidden = collapsed || listing.hidden
    ratings.select(item?.kind === 'pdf' && !item.deleted ? item.id : '')
    watchMetadata()
    showDetails.hidden = !item
    if (info.hidden || item?.deleted || item?.id !== cover?.id) {
      preview?.abort()
      cover = undefined
    }
    info.replaceChildren()
    if (info.hidden) return
    const heading = element('div', 'rl-header')
    if (!item) {
      heading.append(element('h2', '', '文献详情'), hideDetails)
      const hint = element('div', 'rl-empty')
      hint.append(icon(FileText), element('span', '', '选择文献或文件夹查看详情'))
      info.append(heading, hint)
      return
    }
    heading.append(element('h2', '', item.kind === 'pdf' ? '文献详情' : '文件夹详情'))
    if (!item.deleted) {
      const mark = button(item.favorite ? '取消收藏' : '收藏', Star, () => {
        void mutate(() => api.patch(item.id, { favorite: !item.favorite }, signal))
      }, 'rl-icon rl-mark')
      mark.setAttribute('aria-pressed', String(item.favorite))
      heading.append(mark)
    }
    heading.append(hideDetails)
    const body = element('div', 'rl-info')
    info.append(heading, body)
    const summary = element('dl')
    const field = (key: string, value: string | null) => summary.append(element('dt', '', key), element('dd', '', value || '暂无'))
    if (item.kind === 'pdf') {
      if (!item.deleted) {
        if (!cover) {
          const node = element('div', 'rl-cover', '正在加载预览…')
          cover = { id: item.id, node }
          const page = element('canvas')
          page.setAttribute('aria-label', 'PDF 首页预览')
          const controller = preview = new AbortController()
          thumbnail(item.id, page, controller.signal).then(() => {
            if (!controller.signal.aborted) node.replaceChildren(page)
          }).catch(() => { node.textContent = '暂无预览' })
        }
        body.append(cover.node)
      }
      body.append(element('h2', '', item.title || item.name), element('p', '', item.author || '暂无'))
      field('年份', item.year)
      field('页数', item.pages ? `${item.pages} 页` : null)
      field('大小', size(item.size))
      body.append(summary)
      if (!item.deleted) {
        const actions = element('div', 'rl-complete')
        actions.append(button('补全论文信息', FileSearch, () => completion.open([item], true)))
        body.append(actions, ratings.section)
      }
      body.append(element('div', 'rl-abstracts'))
      noteDetails(item, body)
    } else {
      body.append(icon(Folder), element('h2', '', item.name))
      const count = children.get(item.id)?.filter(child => child.deleted === item.deleted).length ?? 0
      field('包含', `${count} 项`)
      field('修改时间', date(item.modified))
      field('位置', ['文献库', ...ancestors(parent(item)).map(folder => folder.name)].join(' / '))
      body.append(summary)
    }
    if (item.deleted) info.append(button('恢复到原位置', RotateCcw, () => restore(item), 'rl-open'))
    else info.append(button(item.kind === 'pdf' ? '打开 PDF' : '打开文件夹', BookOpen, () => activate(item), 'rl-open'))
  }

  function contextMenu(event: MouseEvent, item: Item, row: HTMLElement) {
    event.preventDefault()
    menu.replaceChildren()
    function entry(label: string, glyph: Icon, action: () => void, cls = '') {
      const option = button(label, glyph, () => { menu.hidden = true; row.focus(); action() }, cls)
      option.setAttribute('role', 'menuitem')
      menu.append(option)
      return option
    }
    if (item.deleted) entry('恢复', RotateCcw, () => restore(item))
    else {
      entry('打开', FolderOpen, () => activate(item)).append(element('span', '', 'Enter'))
      if (item.kind === 'pdf') entry('补全论文信息', FileSearch, () => completion.open([item], true))
      entry('重命名', Pencil, () => edit('rename', item))
      entry('移动到', FolderInput, () => edit('move', item))
      entry('删除', Trash2, () => edit('delete', item), 'rl-danger')
    }
    menu.hidden = false
    const bounds = root.getBoundingClientRect()
    const rect = row.getBoundingClientRect()
    const x = (event.clientX || rect.x + 20) - bounds.left
    const y = (event.clientY || rect.y + rect.height) - bounds.top
    menu.style.left = `${Math.max(0, Math.min(x, bounds.width - menu.offsetWidth - 4))}px`
    menu.style.top = `${Math.max(0, Math.min(y, bounds.height - menu.offsetHeight - 4))}px`
    const options = Array.from(menu.querySelectorAll('button'))
    options[0].focus()
    menu.onkeydown = event => {
      if (event.key === 'Escape') { menu.hidden = true; row.focus() }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const index = options.indexOf(document.activeElement as HTMLButtonElement)
        const offset = event.key === 'ArrowDown' ? 1 : -1
        options[(index + offset + options.length) % options.length].focus()
      }
    }
  }

  function notify(messageText: string, retry = false) {
    message.hidden = !messageText
    message.replaceChildren(element('span', '', messageText))
    if (retry) message.append(button('重新加载', RotateCcw, () => void refresh()))
    message.append(button('关闭提示', X, () => { message.hidden = true }, 'rl-icon'))
  }

  // Update Note badges and abstracts in place. A background deletion should
  // not detach the focused row, the publication editor or an open picker.
  function syncNotes(entries: Item[]) {
    if (entries.length !== items.length) return false
    // If the PDF had no abstract, Read may have used the generated one here.
    const otherFields = ({abstract, noteState, noteMissing, noteAbstract, citationCount, ...rest}: Item) => JSON.stringify(rest)
    const updates: Item[] = []
    for (const next of entries) {
      const item = get(next.id)
      if (!item || otherFields(next) !== otherFields(item)) return false
      if (item.abstract !== next.abstract || !sameNote(item, next)) updates.push(next)
    }
    if (!updates.length) return true
    for (const next of updates) {
      const item = get(next.id)!
      Object.assign(item, next, { noteMissing: next.noteMissing })
      trackTask(item)
      const caption = listing.querySelector(`[data-id="${CSS.escape(item.id)}"] .rl-caption`)
      if (caption) captionInfo(item, caption)
      if (selection === item.id) {
        watchMetadata()
        const body = info.querySelector('.rl-info')
        if (body) noteDetails(item, body)
      }
    }
    completion.sync()
    changed(items)
    return true
  }

  async function refresh(quiet = false) {
    const generation = ++version
    if (unavailable) {
      message.hidden = true
      empty.replaceChildren(icon(FolderOpen), element('strong', '', '正在打开文献库…'))
    }
    try {
      const entries = await api.items(signal)
      if (generation !== version || signal.aborted) return false
      if (!loaded) auto.ready()
      if (quiet && syncNotes(entries)) return true
      const scroll = quiet ? info.querySelector('.rl-info')?.scrollTop : undefined
      items = [...entries].sort((a, b) => Number(a.kind === 'pdf') - Number(b.kind === 'pdf') || names.compare(a.name, b.name))
      byId = new Map(items.map(item => [item.id, item]))
      completion.sync()
      children.clear()
      for (const item of items) {
        const siblings = children.get(item.parentId) ?? []
        siblings.push(item)
        children.set(item.parentId, siblings)
      }
      loaded = true
      unavailable = false
      message.hidden = true
      tracking.clear()
      for (const item of items) if (item.noteState || recentImports.has(item.id)) trackTask(item)
      render()
      if (scroll) info.querySelector('.rl-info')?.scrollTo(0, scroll)
      changed(items)
      return true
    } catch (error) {
      if (generation !== version || signal.aborted) return false
      if (!loaded) {
        unavailable = true
        render()
      }
      notify((error as Error).message, true)
      return false
    }
  }

  async function mutate(action: () => Promise<unknown>, onError?: (message: string) => void) {
    if (busy) return
    busy = true
    updateActions()
    try {
      await action()
      if (!signal.aborted) await refresh()
    } catch (error) {
      if (!signal.aborted) (onError ?? notify)((error as Error).message)
    } finally {
      busy = false
      updateActions()
    }
  }

  function restore(item?: Item) {
    if (!item?.deleted) return
    void mutate(async () => {
      const restored = await api.patch(item.id, { deleted: false }, signal)
      directory = restored.parentId
      location = 'all'
      search.value = ''
      selection = restored.id
      for (const dir of ancestors(parent(restored))) expanded.add(dir.id)
    })
  }

  function edit(action: 'create' | 'rename' | 'move' | 'delete', item?: Item, target = directory) {
    if (busy || !loaded || action !== 'create' && !item) return
    const title = { create: '新建文件夹', rename: '重命名', move: '移动到', delete: '删除' }[action]
    const submit = { create: '创建', rename: '保存', move: '移动', delete: '移入回收站' }[action]
    const form = element('form')
    dialog.replaceChildren(form)
    dialog.setAttribute('aria-label', title)
    form.append(element('h2', '', title))
    const input = element('input')
    const select = element('select')
    if (action === 'delete' && item) {
      const total = items.filter(it => !it.deleted && ancestors(parent(it)).some(dir => dir.id === item.id)).length
      form.append(element('p', '', `将「${item.name}」${total ? '及其下的 ' + total + ' 个项目' : ''}移入回收站？可从回收站恢复。`))
    } else if (action === 'move' && item) {
      select.setAttribute('aria-label', '目标文件夹')
      select.add(new Option('文献库', ''))
      for (const folder of items.filter(it => it.kind === 'folder' && !it.deleted)) {
        const path = ancestors(folder)
        if (!path.some(dir => dir.id === item.id)) select.add(new Option(path.map(dir => dir.name).join(' / '), folder.id))
      }
      select.value = item.parentId ?? ''
      form.append(element('p', '', item.name), select)
    } else {
      input.value = item?.name ?? ''
      input.required = true
      input.placeholder = action === 'create' ? '文件夹名称' : '新名称'
      input.setAttribute('aria-label', input.placeholder)
      form.append(input)
    }
    const error = element('span', 'rl-danger')
    error.setAttribute('role', 'alert')
    const actions = element('div')
    const cancel = button('取消', null, () => dialog.close())
    const confirm = element('button', action === 'delete' ? 'rl-delete' : 'rl-primary', submit)
    actions.append(cancel, confirm)
    form.append(error, actions)
    dialog.showModal()
    if (input.isConnected) {
      input.focus()
      input.setSelectionRange(0, item?.kind === 'pdf' ? item.name.length - 4 : input.value.length)
    }
    if (select.isConnected) select.focus()
    form.onsubmit = event => {
      event.preventDefault()
      confirm.disabled = cancel.disabled = true
      dialog.oncancel = event => event.preventDefault()
      void mutate(async () => {
        const name = input.value.trim()
        if (action === 'create') {
          const folder = await api.folder(name, target, signal)
          directory = target
          location = 'all'
          search.value = ''
          selection = folder.id
          if (target) expanded.add(target)
        } else if (item) {
          if (action === 'delete') await api.patch(item.id, { deleted: true }, signal)
          if (action === 'rename') await api.patch(item.id, { name }, signal)
          if (action === 'move') await api.patch(item.id, { parentId: select.value || null }, signal)
        }
        dialog.oncancel = null
        dialog.close()
      }, msg => {
        dialog.oncancel = null
        confirm.disabled = cancel.disabled = false
        error.textContent = msg
      })
    }
  }

  function upload(files: File[]) {
    if (!files.length || busy || !loaded || location === 'trash') return
    const target = directory
    const errors: string[] = []
    const imported: string[] = []
    void mutate(async () => {
      for (const [index, file] of files.entries()) {
        if (signal.aborted) return
        count.textContent = `正在上传 ${index + 1} / ${files.length}　${file.name}`
        try {
          if (file.size > 100 * 1024 ** 2) throw new Error('单个文件不能超过 100 MiB')
          const item = await api.upload(file, target, signal)
          imported.push(item.id)
          if (directory === target && location !== 'trash') {
            location = 'all'
            search.value = ''
            filter.value = ''
            selection = item.id
          }
        } catch (error) { errors.push(`${file.name} · ${(error as Error).message}`) }
      }
    }).then(() => {
      if (signal.aborted) return
      if (errors.length) notify(errors.join('；'))
      for (const id of imported) {
        const item = get(id)
        if (item) {
          recentImports.set(id, Date.now() + 60000)
          trackTask(item)
        }
      }
      void ratings.schedule(imported)
      if (errors.length < files.length) root.dispatchEvent(new CustomEvent('read:imported', {bubbles:true}))
    })
  }

  picker.onchange = () => { upload(Array.from(picker.files ?? [])); picker.value = '' }
  main.ondragover = event => {
    if (event.dataTransfer?.types.includes('Files')) {
      event.preventDefault()
      if (location !== 'trash' && !busy && loaded) main.classList.add('rl-drop')
    }
  }
  main.ondragleave = event => {
    if (!(event.relatedTarget instanceof Node) || !main.contains(event.relatedTarget)) main.classList.remove('rl-drop')
  }
  main.ondrop = event => {
    event.preventDefault()
    main.classList.remove('rl-drop')
    upload(Array.from(event.dataTransfer?.files ?? []))
  }
  search.oninput = () => { listing.scrollTop = 0; render() }
  function outside(event: Event) {
    const target = event.target as Node
    if (!menu.contains(target)) menu.hidden = true
    if (!nav.contains(target) && !showNav.contains(target) && !menu.contains(target)) root.classList.remove('rl-show-nav')
    if (!info.contains(target) && !showDetails.contains(target)) root.classList.remove('rl-show-details')
  }
  document.addEventListener('pointerdown', outside, { signal })
  document.addEventListener('focusin', outside, { signal })
  root.onkeydown = event => {
    if (event.key === 'Escape') root.classList.remove('rl-show-nav', 'rl-show-details')
  }
  switchView(false)
  render()
  void refresh()
  return {
    refresh,
    destroy() {
      lifetime.abort()
      libraryObserver.disconnect()
      metadataRequest?.abort()
      window.clearTimeout(progressTimer)
      window.clearTimeout(metadataTimer)
      preview?.abort()
      dialog.close()
      root.remove()
    },
  }
}
