import { ChevronRight, FileText, Folder, Maximize2 } from 'lucide'
import { api, button, div, el, icon, pathOf } from './ui'
import './writer-diff.css'

type Counts = { added: number; removed: number }
export type FileChange = Partial<Counts> & { path: string; kind?: string; binary?: boolean }
type Patch = FileChange & { diff: string }
type Changes = {
  files: string[]
  before?: string
  revision?: string
  counts?: Counts
  changes?: FileChange[]
}

// Only a hunk header resets the old and new line numbers. In a hunk, even
// lines starting with +++ or --- can be ordinary edits to the manuscript.
function* patchRows(text: string) {
  let left = 0, right = 0, started = false
  for (const [line] of text.matchAll(/[^\r\n]+/g)) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk) {
      left = Number(hunk[1])
      right = Number(hunk[2])
      started = true
    } else if (!started && /^(---|\+\+\+) /.test(line)) continue
    const row = el('tr')
    // A change of the project's main file uses a pair of unnumbered -/+ lines.
    const code = started ? /^[+ -]/.test(line) : /^[+-] /.test(line)
    if (!code) {
      const note = el('td', 'wd-hunk', line === '\\ No newline at end of file' ? '文件末尾没有换行符' : line)
      note.colSpan = 4
      row.append(note)
    } else {
      const add = line[0] === '+', remove = line[0] === '-'
      row.className = add ? 'wd-insert' : remove ? 'wd-delete' : ''
      row.append(
        el('td', 'wd-number', !started || add ? '' : String(left++)),
        el('td', 'wd-number', !started || remove ? '' : String(right++)),
        el('td', 'wd-sign', line[0]),
        el('td', 'wd-code', line.slice(1)),
      )
    }
    yield row
  }
}

function renderPatch(body: HTMLElement, path: string, diff: string) {
  const table = el('table')
  table.setAttribute('aria-label', path + ' 的差异')
  const rows = patchRows(diff)
  const more = button('显示更多行', undefined, append)
  let next = rows.next()
  function append() {
    const chunk = document.createDocumentFragment()
    for (let i = 0; i < 200 && !next.done; i++) {
      chunk.append(next.value)
      next = rows.next()
    }
    table.append(chunk)
    if (next.done) more.remove()
  }
  if (next.done) body.replaceChildren(el('p', '', '没有可显示的逐行差异。'))
  else {
    body.replaceChildren(table, more)
    append()
  }
}

function showCounts(node: HTMLElement, counts?: Partial<Counts>, total = false) {
  if (counts?.added == null || counts.removed == null) return
  node.replaceChildren(
    el('span', total ? 'wa-added' : '', '+' + counts.added),
    el('span', total ? 'wa-removed' : '', '−' + counts.removed),
  )
}

function extension(change: FileChange) {
  if (change.kind === 'folder') return '目录'
  if (change.kind === 'main') return '主文件'
  return change.path.match(/\.([^.\/]+)$/)?.[1].toUpperCase() || '文件'
}

function fileRow(change: FileChange, url: string, signal: AbortSignal, onRead: (item: FileChange) => void) {
  const row = el('details', 'wd-file')
  const label = el('summary')
  const path = el('span', 'wd-path', change.path)
  const stats = div('wd-counts')
  const type = el('span', 'wd-type')
  const body = div('wd-body')
  const glyph = el('span', 'wd-icon')
  path.title = change.path
  label.append(glyph, path, stats, type, icon(ChevronRight, 15))
  row.append(label, body)
  function update(item: FileChange) {
    change = item
    glyph.replaceChildren(icon(item.kind === 'folder' ? Folder : FileText, 15))
    type.textContent = '· ' + extension(item)
    showCounts(stats, item)
  }
  update(change)

  let loading: AbortController | undefined
  let loaded = false
  async function load() {
    if (signal.aborted || loading || loaded || !row.open) return
    if (!url) {
      body.replaceChildren(el('p', '', '这条历史消息没有保存对应版本。'))
      return
    }
    loading = new AbortController()
    const request = AbortSignal.any([signal, loading.signal])
    const query = new URLSearchParams({ path: change.path })
    if (change.kind) query.set('kind', change.kind)
    body.replaceChildren(el('p', '', '正在读取差异…'))
    try {
      const patches = await api<Patch[]>(url + '&' + query, undefined, 'GET', request)
      if (request.aborted || !row.isConnected) return
      const patch = patches.find(p => p.path === change.path && (!p.kind || !change.kind || p.kind === change.kind))
      if (!patch) throw Error('该版本中找不到此文件的差异。')
      const { diff, ...metadata } = patch
      update(metadata)
      onRead(metadata)
      renderPatch(body, metadata.path, diff)
      if (metadata.binary) body.append(el('p', '', '二进制文件没有逐行差异。'))
      loaded = true
      const viewport = row.closest('.wa-transcript')?.getBoundingClientRect()
      const { top } = row.getBoundingClientRect()
      if (viewport && top >= viewport.top && top < viewport.bottom) row.scrollIntoView({ block: 'nearest' })
    } catch (error) {
      if (!request.aborted) body.replaceChildren(
        el('p', '', (error as Error).message), button('重试', undefined, load),
      )
    } finally {
      if (!request.aborted) loading = undefined
    }
  }
  row.ontoggle = () => {
    if (row.open) void load()
    else {
      loading?.abort()
      loading = undefined
    }
  }
  return { row, update }
}

export function writerDiff(projectId: string, changes: Changes, openFull: () => void, signal: AbortSignal): HTMLElement {
  const { before, revision, files, counts } = changes
  const url = before && revision ? pathOf(projectId) + '/diff?' +
    new URLSearchParams({ fromRevision: before, toRevision: revision }) : ''
  const entries: FileChange[] = changes.changes?.length ? [...changes.changes] :
    files.map(path => ({ path, ...(files.length === 1 && counts) }))
  const totals = div('wd-counts')
  const label = entries.some(item => item.kind && item.kind !== 'file') ? ' 项更改' : ' 个已更改的文件'
  const head = div('wd-head', el('span', '', entries.length + label), totals,
    button('查看更改', Maximize2, openFull))
  const card = div('wa-diff-card', head)
  const rows = entries.map((item, index) => fileRow(item, url, signal, metadata => {
    entries[index] = metadata
    sum()
  }))
  for (const { row } of rows) card.append(row)
  function sum() {
    let added = 0, removed = 0
    for (const item of entries) {
      if (item.added == null || item.removed == null) return showCounts(totals, counts, true)
      added += item.added
      removed += item.removed
    }
    showCounts(totals, { added, removed }, true)
  }
  sum()
  // Old conversations only carry the paths and the total. Fetch metadata
  // once the card scrolls into view; never fetch all historical patches.
  if (url && !changes.changes?.length && (files.length > 1 || !counts)) {
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return
      observer.disconnect()
      if (signal.aborted) return
      api<FileChange[]>(url + '&summary=true', undefined, 'GET', signal).then(items => {
        if (!card.isConnected || signal.aborted || !items.length) return
        // Legacy messages have paths only. Preserve the order of duplicate labels
        // (e.g. a folder named 主文件 and a change of the designated main file).
        const byPath = new Map<string, FileChange[]>()
        for (const item of items) {
          const matches = byPath.get(item.path) ?? []
          matches.push(item)
          byPath.set(item.path, matches)
        }
        files.forEach((path, index) => {
          const item = byPath.get(path)?.shift()
          if (item) {
            entries[index] = item
            rows[index].update(item)
          }
        })
        sum()
      }).catch(() => {
        // Leave the saved totals intact. Opening a file can still retry its own diff.
      })
    })
    observer.observe(card)
  }
  return card
}
