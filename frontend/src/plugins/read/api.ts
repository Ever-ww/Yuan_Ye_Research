import type { ProviderSummary } from '../../shared/translation'
import type { Rating } from './ratings'
import { ProviderCatalog } from './provider-catalog'

export type NoteTask = 'summary' | 'citations' | 'both'

export interface Item {
  id: string
  kind: 'folder' | 'pdf'
  name: string
  parentId: string | null
  modified: string
  size: number
  favorite: boolean
  deleted: boolean
  recent: string | null
  title: string | null
  author: string | null
  year: string | null
  pages: number | null
  abstract: string | null
  bookmarks: number[]
  rating?: Rating
  inspected?: boolean
  noteState?: 'waiting' | 'running' | 'blocked' | 'done' | null
  noteMissing?: NoteTask | null
  noteAbstract?: string | null
  citationCount?: number | null
}

export type NoteMetadata = Pick<Item, 'noteState' | 'noteMissing' | 'noteAbstract' | 'citationCount'>

export function sameNote(a: NoteMetadata, b: NoteMetadata) {
  return a.noteState === b.noteState && a.noteMissing === b.noteMissing &&
    a.noteAbstract === b.noteAbstract && a.citationCount === b.citationCount
}

export type AutoSummary = {
  enabled: boolean; available: boolean; changed: boolean
  noteRevision?: number
  needsCitationConsent?: boolean
  activePaper?: string; revision?: number; state?: 'idle' | 'waiting' | 'running' | 'blocked'
}

export interface Provider extends ProviderSummary {
  url: string
  appId: string
  region: string
  hasKey: boolean
  proxyMode: 'direct' | 'system' | null
  defaultProxyMode: 'direct' | 'system' | null
  origin: 'default' | 'environment' | 'saved'
}

export type ProviderInput = Partial<Pick<Provider, 'url' | 'appId' | 'region' | 'models' | 'revision' | 'proxyMode'>> & { key?: string }

type Patch = Partial<Pick<Item, 'name' | 'parentId' | 'favorite' | 'deleted' | 'bookmarks'>> | { recent: true }
type PaperContext = { paperId: string; contextId: string }
type Translation = {
  provider: string; model: string; source: string; target: string; text: string; revision?: string
} & Partial<PaperContext>
const base = '/api/read'

export async function responseFor(path: string, signal?: AbortSignal, body?: object, method = 'POST') {
  const options: RequestInit = { signal, cache: 'no-store', redirect: 'error' }
  if (body) {
    options.method = method
    options.headers = { 'X-YY-Action': '1' }
    if (body instanceof FormData) options.body = body
    else {
      options.headers['Content-Type'] = 'application/json'
      options.body = JSON.stringify(body)
    }
  }
  return fetch(base + path, options).catch(error => {
    if (signal?.aborted) throw error
    throw new Error('无法连接 YY，请检查本机服务后重试。')
  })
}

async function readResult<T>(path: string, response: Response): Promise<T> {
  const result = await response.json().catch(() => undefined)
  if (response.ok && result === null && /\/annotations\/(highlight|delete)$/.test(path)) return result as T
  if (path.split('?')[0] === '/settings' && (response.status === 404 || (response.ok && result == null))) {
    throw new Error('当前 YY 后台尚未支持翻译设置。请保存任务，退出旧版 YY 启动窗口，再从新版目录启动。')
  }
  if (path === '/easyscholar/settings' && (response.status === 404 || (response.ok && !result?.revision))) {
    throw new Error('当前 Read 后台不支持期刊评级。请在「插件 → Read」重启服务后重新读取配置。如果仍无效，请退出旧版 YY 后再启动新版。')
  }
  if ((path === '/paper-subscription' || path === '/auto-summary') && response.status === 404) {
    throw new Error('当前 YY 主服务未加载小记补全功能。请保存工作，退出 YY 后从新版目录重新启动。仍可在本机提取摘要。')
  }
  if (response.status === 404 && (path.endsWith('/summarize') || path.endsWith('/complete'))) {
    throw new Error('补全接口不可用。请确认论文仍在文献库，并从新版目录重启 YY。')
  }
  if (path === '/items' && (response.status === 404 || (response.ok && result == null))) {
    throw new Error('当前 YY 服务没有 Read 接口。请保存任务，退出旧版 YY 启动窗口，再从新版目录启动。')
  }
  if (!response.ok || result == null) {
    if (path === '/translate' && response.status === 409) catalog.refreshIfStale(true)
    throw new Error(typeof result?.detail === 'string' ? result.detail : 'Read 请求失败，请检查输入后重试。')
  }
  return result as T
}

export async function request<T>(path: string, signal?: AbortSignal, body?: object, method = 'POST') {
  return readResult<T>(path, await responseFor(path, signal, body, method))
}

async function translate(data: Translation, signal: AbortSignal, onDelta: (chunk: string) => void) {
  const path = '/translate'
  const response = await responseFor(data.contextId ? path + '?stream=true' : path, signal, data)
  if (!response.ok || !response.headers.get('Content-Type')?.includes('application/x-ndjson')) {
    // Single-shot translation engines and older YY installations return normal JSON.
    return readResult<{ text: string }>(path, response)
  }
  return readStream(response, signal, onDelta, '翻译连接中断，未收到完整译文。', frame =>
    typeof frame?.text === 'string' && frame.text.trim() ? { text: frame.text } : undefined,
    () => catalog.refreshIfStale(true))
}

export async function readStream<T>(
  response: Response, signal: AbortSignal, onDelta: (chunk: string) => void, incomplete: string,
  result: (frame: Record<string, unknown>) => T | undefined, stale: () => void,
) {
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    if (response.status === 409) stale()
    throw new Error(typeof error?.detail === 'string' ? error.detail : incomplete)
  }
  if (!response.body) throw new Error(incomplete)
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(() => { throw new Error(incomplete) })
      if (done) throw new Error(incomplete)
      buffer += value
      let boundary: number
      while ((boundary = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 1)
        if (!line.trim()) continue
        let frame
        try { frame = JSON.parse(line) } catch { throw new Error(incomplete) }
        if (typeof frame?.detail === 'string') {
          if (frame.status === 409) stale()
          throw new Error(frame.detail)
        }
        const final = result(frame)
        if (final !== undefined) return final
        if (typeof frame?.delta !== 'string') throw new Error(incomplete)
        if (!signal.aborted && frame.delta) onDelta(frame.delta)
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

function configure<T>(id: string, action: string, input: ProviderInput, signal?: AbortSignal) {
  return request<T>('/providers/' + encodeURIComponent(id) + '/' + action, signal, input)
}

// Older servers could use a standalone CLI or a saved Read override instead of the Bot.
function checkOrcaTarget(provider: ProviderSummary) {
  if (provider.id !== 'orca') return
  if (!provider.botMode) {
    provider.configured = false
    provider.botHint = '当前 Read 后台尚未支持小译。请保存工作并重启 YY。'
  } else if ('agentOverride' in provider && provider.agentOverride) {
    provider.configured = false
    provider.botMode = undefined
    provider.botHint = '旧版 Read 后台仍在使用单独的 Agent 设置。请保存工作并重启 YY，让翻译模型跟随小译。'
  }
}

async function readProviders<T extends ProviderSummary>(path: string, signal?: AbortSignal) {
  const items = await request<T[]>(path, signal)
  items.forEach(checkOrcaTarget)
  return items
}

async function update(id: string, action: string, input: ProviderInput, signal?: AbortSignal) {
  const provider = await configure<Provider>(id, action, input, signal)
  checkOrcaTarget(provider)
  if (!signal?.aborted) catalog.changed(provider)
  return provider
}

export const catalog = new ProviderCatalog(readProviders)

export const api = {
  orcaLive: (connect?: boolean) => request<{ connected: boolean; pendingDisconnect?: boolean }>(
    '/orca/live', undefined, connect === undefined ? undefined : { connect }),
  items: (signal?: AbortSignal) => request<Item[]>('/items', signal),
  autoSummary: (signal: AbortSignal) => request<AutoSummary>('/auto-summary', signal),
  setAutoSummary: (enabled: boolean, signal: AbortSignal) =>
    request<{ enabled: boolean }>('/auto-summary', signal, enabled
      ? { enabled, confirm: true, includeCitations: true } : { enabled, confirm: true }),
  paperSubscription: (signal: AbortSignal) => request<{available: boolean}>('/paper-subscription', signal),
  async checkNote(signal: AbortSignal) {
    const response = await fetch('/api/note/agent/paper-status', {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    })
    if (!response.ok) throw Error('无法连接 Note。请在插件管理中检查 Note 和 Orca 是否已启动。')
    return await response.json() as { bot: 'ready' | 'missing' | 'conflict' | 'unavailable'; papers: boolean }
  },
  complete: (id: string, signal: AbortSignal) =>
    request<Item>('/items/' + encodeURIComponent(id) + '/complete', signal, {}),
  summarize: (id: string, signal: AbortSignal, task: NoteTask) =>
    request<Pick<Item, 'noteState' | 'citationCount'>>('/items/' + encodeURIComponent(id) + '/summarize', signal,
      task === 'citations' ? { confirm: true, includeCitations: true } :
        task === 'summary' ? { confirm: true, summaryOnly: true } : { confirm: true }),
  metadata: (id: string, signal: AbortSignal) =>
    request<NoteMetadata & Pick<Item, 'id' | 'modified' | 'abstract' | 'title' | 'author' | 'year'>>(
      '/items/' + encodeURIComponent(id) + '/metadata', signal),
  folder: (name: string, parentId: string | null, signal?: AbortSignal) =>
    request<Item>('/folders', signal, { name, parentId }),
  upload(file: File, parentId: string | null, signal?: AbortSignal) {
    const form = new FormData()
    form.append('file', file)
    return request<Item>('/files' + (parentId ? '?parentId=' + encodeURIComponent(parentId) : ''), signal, form)
  },
  pdf: (id: string) => base + '/items/' + encodeURIComponent(id) + '/pdf',
  patch: (id: string, fields: Patch, signal?: AbortSignal) =>
    request<Item>('/items/' + encodeURIComponent(id), signal, fields, 'PATCH'),
  providerSettings: (signal: AbortSignal, local: (items: Provider[]) => void) =>
    catalog.settings(async () => {
      const items = await readProviders<Provider & { needsProbe?: boolean }>('/settings?cached=true', signal)
      if (signal.aborted || !items.some(item => item.needsProbe)) return items
      // Paint local forms immediately. Publish only the resolved list to the
      // reader, under one revision, so a late probe cannot undo a form save.
      local(items.filter(item => !item.needsProbe))
      return readProviders<Provider>('/settings', signal)
    }, signal),
  saveProvider: (id: string, input: ProviderInput, signal?: AbortSignal) => update(id, 'save', input, signal),
  clearProvider: (id: string, revision: string, signal?: AbortSignal) => update(id, 'clear', { revision }, signal),
  testProvider: (id: string, input: ProviderInput, signal?: AbortSignal) =>
    configure<{ text: string }>(id, 'test', input, signal),
  discoverProvider: (id: string, input: ProviderInput, signal?: AbortSignal) =>
    configure<{ models: string[] }>(id, 'discover', input, signal),
  translate,
  closeContext: (data: PaperContext) => request('/translation-context/close', undefined, data),
}
