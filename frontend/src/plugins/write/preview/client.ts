import { api, base, pathOf } from '../ui'

export interface BuildResult {
  buildKey?: string
  pdfRevision?: string
  repairId?: string
  ok: boolean
  revision: string
  engine: string
  hasPdf: boolean
  previewWithErrors?: boolean
  hasLastGood?: boolean
  log: string
  issues: { path: string; line: number; message: string; dependencyHint?: string }[]
}

export interface PdfSelection {
  text: string
  page: number
  path?: string
  line?: number
  column?: number
  endLine?: number
  revision?: string
}

export interface PreviewHooks {
  quote: (selection: PdfSelection) => void
  translate: (text: string, rect: DOMRect) => void
  source: (path: string, line: number, column?: number) => void
  notify: (message: string) => void
  showLog?: () => void
}

export interface Mapping {
  path?: string
  line?: number
  column?: number
  endLine?: number
  exact?: boolean
  text?: string
  page?: number
  x?: number
  y?: number
  width?: number
  height?: number
}

export interface CompilerInfo {
  engines: string[]
  install: string
  synctex: boolean
  tinytex?: {
    supported: boolean
    state: 'idle' | 'downloading' | 'verifying' | 'extracting' | 'checking' | 'ready' | 'cancelled' | 'error'
    id: string
    downloaded: number
    total: number
    speed: number
    recorded?: number
    error: string
  }
}

export const getCompilers = (signal?: AbortSignal) =>
  api<CompilerInfo>('/compilers', undefined, 'GET', signal)
export const compile = (id: string, revision: string, engine: string, stopOnError: boolean, manual: boolean, signal?: AbortSignal) =>
  api<BuildResult>(pathOf(id) + '/compile', { revision, engine, stopOnError, manual }, 'POST', signal)
export const lastGoodPdf = (id: string) => base + pathOf(id) + '/pdf?lastGood=true'
export const buildInfo = (id: string, signal?: AbortSignal) =>
  api<BuildResult>(pathOf(id) + '/build', undefined, 'GET', signal)
export const pdfUrl = (id: string, revision: string) =>
  base + pathOf(id) + '/pdf?revision=' + encodeURIComponent(revision)
export const sync = (id: string, body: object, signal: AbortSignal) =>
  api<Mapping>(pathOf(id) + '/synctex', body, 'POST', signal)
