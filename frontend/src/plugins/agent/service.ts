export type Operation = 'start' | 'stop' | 'restart' | 'download' | 'install' | 'desktop'

// Starting a shared instance may require discovery, two signature checks and a web readiness wait.
export const desktopTimeout = 180000

export const orcaWeb = new URL('http://127.0.0.1:6768/web-index.html')

export interface OrcaStatus {
  available: boolean
  installed: boolean
  running: boolean
  downloaded: boolean
  supported: boolean
  operation: Operation | null
  downloadProgress?: {
    phase: 'preparing' | 'downloading' | 'retrying' | 'verifying'
    received: number
    total: number | null
  }
  error?: string
  canStop?: boolean
  ownedBySession?: boolean
  instanceId?: string
}

// The manager is independent of the workspace panel and can outlive plugin deactivation.
export const serviceChanged = new EventTarget()

// Only Orca knows the grant. The two v1 flags also meant "dismissed the
// banner" or "tried the native page", so neither can safely skip this screen.
type ConnectionView = 'local' | 'manual' | 'workspace'
const workspaceKey = 'yy.agent.openWorkspace.v2'
function initialView(): ConnectionView {
  // A link may open the empty YY card, never initiate an authorization or
  // send a value from the address bar to Orca.
  const url = new URL(location.href)
  if (url.searchParams.get('plugin') === 'agent' && url.searchParams.get('connection') === 'manual') {
    url.searchParams.delete('connection')
    try { history.replaceState(history.state, '', url) } catch { /* Optional URL cleanup. */ }
    return 'manual'
  }
  try {
    if (localStorage.getItem(workspaceKey) === '1') return 'workspace'
  } catch { /* Storage is optional. */ }
  return 'local'
}

export const connection = { view: initialView(), events: new EventTarget() }
export function showConnection(view: ConnectionView) {
  connection.view = view
  connection.events.dispatchEvent(new Event('change'))
}

export function openWorkspace(remember: boolean) {
  try {
    if (remember) localStorage.setItem(workspaceKey, '1')
    else localStorage.removeItem(workspaceKey)
  } catch { /* Storage is optional. */ }
  showConnection('workspace')
}

export function returnToLocal() {
  try { localStorage.removeItem(workspaceKey) } catch { /* Storage is optional. */ }
  showConnection('local')
}

export async function submitAction(action: Operation, signal: AbortSignal, instanceId?: string) {
  const headers: Record<string, string> = { 'X-YY-Action': '1' }
  if (instanceId) headers['X-YY-Instance'] = instanceId
  try {
    const response = await fetch('/api/orca/' + action, { method: 'POST', headers, signal, redirect: 'error' })
    const result = await response.json()
    if (!response.ok || !result.ok) return result.error || '操作失败，请重试。'
  } catch {
    return '未收到本机服务的回复，请确认当前状态后再试。'
  }
}
