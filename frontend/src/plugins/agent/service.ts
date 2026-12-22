export type Operation = 'start' | 'stop' | 'restart' | 'download' | 'install'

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

// This preference controls only the tip. The Orca page owns the actual grant.
const hintKey = 'yy.agent.hidePairHint.v1'
export const pairHint = { visible: true, requested: false, events: new EventTarget() }
try {
  pairHint.visible = localStorage.getItem(hintKey) !== '1' && sessionStorage.getItem(hintKey) !== '1'
} catch { /* private mode */ }

function updatePairHint(visible: boolean) {
  pairHint.visible = visible
  // Only the explicit "显示配对提示" action reopens a hidden hint.
  pairHint.requested = visible
  pairHint.events.dispatchEvent(new Event('change'))
}

// Only an explicit dismissal or handoff applies to other tabs. An idle tip
// disappearing in this tab says nothing about a different browser's grant.
window.addEventListener('storage', event => {
  if (event.key === hintKey && event.newValue === '1' && event.storageArea === localStorage) {
    updatePairHint(false)
  }
})

export function setPairHint(visible: boolean, scope: 'browser' | 'tab' = 'browser') {
  try {
    if (visible) {
      sessionStorage.removeItem(hintKey)
      localStorage.removeItem(hintKey)
    } else if (scope === 'tab') sessionStorage.setItem(hintKey, '1')
    else localStorage.setItem(hintKey, '1')
  } catch { /* The in-memory choice still works in this tab. */ }
  updatePairHint(visible)
}

export async function submitAction(action: Operation | 'desktop', signal: AbortSignal, instanceId?: string) {
  const headers: Record<string, string> = { 'X-YY-Action': '1' }
  if (instanceId) headers['X-YY-Instance'] = instanceId
  try {
    const response = await fetch('/api/orca/' + action, { method: 'POST', headers, signal })
    const result = await response.json()
    if (!response.ok || !result.ok) return result.error || '操作失败，请重试。'
  } catch {
    return '未收到本机服务的回复，请确认当前状态后再试。'
  }
}
