import { watch } from 'node:fs'
import { open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { regularFile, vaultFolder } from './automation-files.mjs'
import { diagnose } from '../yy/diagnostics.mjs'

const topic = 'read.paper.created'

// The suffix narrows the search. Only the full Read ID can bind a newly
// discovered or restored file. Do not follow links, or use a note as a path.
async function index(folder) {
  const files = new Map()
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const id = / · ([a-f0-9]{12})\.md$/i.exec(entry.name)?.[1]?.toLowerCase()
    if (!id) continue
    files.set(id, !files.has(id) && entry.isFile() ? entry.name : null)
  }
  return files
}

async function belongs(folder, name, id, known) {
  if (!name) return false
  const path = join(folder, name)
  if (known.has(path)) return known.get(path) === id
  if (!await regularFile(path)) return false
  const file = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(8192)
    const { bytesRead } = await file.read(buffer)
    const header = buffer.toString('utf8', 0, bytesRead).split(/\r?\n---(?:\r?\n|$)/, 1)[0]
    const actual = /^\uFEFF?---\r?\n/.test(header) &&
      /^read_id:[ \t]*["']?([a-f0-9]{32})["']?[ \t]*\r?$/m.exec(header)?.[1]
    if (actual) known.set(path, actual)
    return actual === id
  } finally { await file.close() }
}

async function difference(row, dirs, summaries, citations, known) {
  const key = row.paperId.slice(0, 12)
  const summary = summaries.get(key)
  const citation = citations.get(key)
  if (summary === null || citation === null || (summary && citation && summary !== citation)) return
  const name = row.noteName || summary || citation || null
  if ((summary && name !== summary) || (citation && name !== citation)) return
  if (name && (name.length > 160 || !name.endsWith(' · ' + key + '.md') ||
      /^[.\s]|[<>:"/\\|?*#\[\]\x00-\x1f]/.test(name))) return
  try {
    const a = await belongs(dirs[0], summary, row.paperId, known)
    const b = await belongs(dirs[1], citation, row.paperId, known)
    if (row.summary !== Number(a) || row.citation !== Number(b))
      return { paperId: row.paperId, seq: row.seq, noteName: name, summary: a, citation: b }
  } catch { return } // Temporary read errors are not deletions.
}

// Observe only the two generated directories, regardless of the Bot switch.
// File changes can refresh status but never request work or modify a note.
export function watchPaperNotes(events, data) {
  if (!events) return () => {}
  let disposed = false, dirty = false, active, timer
  const watchers = new Map()
  const known = new Map()
  const opened = () => events.provider(topic)
  function schedule() {
    if (disposed) return
    dirty = true
    clearTimeout(timer)
    timer = setTimeout(refresh, 350)
    timer.unref()
  }
  function observe(dir) {
    if (watchers.has(dir)) return
    try {
      const watcher = watch(dir, { persistent: false }, (kind, name) => {
        if (!name || /\.md$/i.test(name)) {
          if (name) known.delete(join(dir, name))
          else known.clear()
          schedule()
        }
      })
      watchers.set(dir, watcher)
      watcher.once('error', () => {
        watcher.close()
        watchers.delete(dir)
      })
    } catch { /* The periodic rescan also covers hosts without file watches. */ }
  }
  async function scan(provider) {
    if (!provider?.listLinks) return
    const dirs = await Promise.all(['论文', '引用'].map(name => vaultFolder(data, name)))
    if (disposed) return
    dirs.forEach(observe)
    const [summaries, citations] = await Promise.all(dirs.map(index))
    let after
    do {
      if (disposed || provider !== opened()) return
      const page = await provider.listLinks(after)
      const changes = []
      for (const row of page.papers) {
        const change = await difference(row, dirs, summaries, citations, known)
        if (change) changes.push(change)
      }
      if (disposed || provider !== opened() || dirty) return
      if (changes.length) await provider.syncLinks(page.libraryId, changes)
      after = page.next
    } while (after)
  }
  function flush() {
    if (disposed || (!dirty && !active)) return
    if (!active) active = (async () => {
      do {
        dirty = false
        await scan(opened())
      } while (dirty && !disposed)
    })().finally(() => { active = undefined })
    return active
  }
  function refresh() {
    if (disposed) return
    dirty = true
    void flush()?.catch(error => {
      diagnose('note', 'paper.presence.error', { error }, 'warn')
    })
  }
  const remove = events.provide('note.paper.presence', flush)
  let previous
  function connect() {
    if (opened() !== previous) {
      previous = opened()
      refresh()
    }
  }
  const unsubscribe = events.subscribe(topic, connect)
  connect()
  const periodic = setInterval(refresh, 120000)
  periodic.unref()
  return () => {
    disposed = true
    unsubscribe()
    remove()
    clearTimeout(timer)
    clearInterval(periodic)
    for (const watcher of watchers.values()) watcher.close()
  }
}
