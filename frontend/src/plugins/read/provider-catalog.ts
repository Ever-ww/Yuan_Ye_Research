import type { ProviderEntry as Entry, ProviderSummary } from '../../shared/translation'

type FetchList = (path: string, signal?: AbortSignal) => Promise<Entry[]>

// The cache contains the public fields only. Settings also return app IDs, URLs
// and other form-specific fields, which should stay in the settings panel.
function summary(item: Entry): ProviderSummary {
  const { id, name, kind, configured, local, revision, agent, models,
    botMode, botHint } = item
  return { id, name, kind, configured, local, revision, agent, models,
    botMode, botHint }
}

export class ProviderCatalog extends EventTarget {
  private signal?: AbortSignal
  private items?: ProviderSummary[]
  private loading?: Promise<void>
  private checking?: Promise<void>
  private expires = 0
  private version = 0
  private readonly updated = new Map<string, number>()

  private readonly fetchList: FetchList

  constructor(fetchList: FetchList) {
    super()
    this.fetchList = fetchList
  }

  start(signal: AbortSignal) {
    this.signal = signal
    signal.addEventListener('abort', () => {
      this.items = this.loading = this.checking = undefined
      this.expires = 0
      this.updated.clear()
    }, { once: true })
    return this.load()
  }

  // Readers own the array they use to process change events, never the shared copy.
  snapshot() {
    return this.items?.slice()
  }

  // Only the first reader can need to wait for the lightweight local snapshot.
  // Closing a paper must not cancel another paper's request.
  load() {
    if (this.items) return Promise.resolve()
    if (!this.loading) {
      const signal = this.signal
      const version = ++this.version
      this.loading = this.fetchList('/providers?cached=true', signal).then(items => {
        if (signal?.aborted) return
        this.accept(items, version)
        if (items.some(p => p.needsProbe)) this.refreshIfStale()
      }).finally(() => {
        if (!signal?.aborted) this.loading = undefined
      })
    }
    return this.loading
  }

  refreshIfStale(force = false) {
    if (!this.items || this.checking || this.signal?.aborted || (!force && Date.now() < this.expires)) return
    const signal = this.signal
    const version = ++this.version
    this.checking = this.fetchList('/providers', signal).then(items => {
      if (!signal?.aborted) this.accept(items, version)
    }).catch(() => {
      // Keep the last usable list on transient failure. A later visit retries.
    }).finally(() => {
      if (!signal?.aborted) this.checking = undefined
    })
  }

  async settings<T extends ProviderSummary>(read: () => Promise<T[]>, signal?: AbortSignal) {
    const version = ++this.version
    const items = await read()
    if (!signal?.aborted && !this.signal?.aborted) this.accept(items, version)
    return items
  }

  changed(item: ProviderSummary) {
    if (this.items && !this.signal?.aborted) this.accept([item], ++this.version)
  }

  private accept(entries: Entry[], version: number) {
    if (!entries.length) throw new Error('未能读取翻译服务，请重试。')
    const items = this.items ??= []
    for (const entry of entries) {
      // A slow Orca probe can finish after a settings save or manual detection.
      if ((this.updated.get(entry.id) ?? 0) > version) continue
      this.updated.set(entry.id, version)
      if (entry.id === 'orca') {
        this.expires = entry.needsProbe ? 0 : Date.now() + (entry.configured ? 30000 : 3000)
      }
      const next = summary(entry)
      const index = items.findIndex(item => item.id === next.id)
      if (index === -1) {
        items.push(next)
      } else if (JSON.stringify(items[index]) !== JSON.stringify(next)) {
        items[index] = next
        this.dispatchEvent(new CustomEvent('change', { detail: next }))
      }
    }
    if (!items.some(p => p.id === 'orca')) this.expires = Date.now() + 30000
  }
}
