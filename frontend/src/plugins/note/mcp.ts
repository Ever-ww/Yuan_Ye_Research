import { noteClient } from './client'

type Binding = { state: 'connected' | 'disconnected' | 'conflict' | 'unavailable', hint?: string }
type Action = 'connect' | 'disconnect'
type Status = Binding & { pending?: Action | 'check' }

const changes = new EventTarget()
const key = 'yy.note.mcp.v1'
let current: Status = { state: 'unavailable' }
let request: Promise<void> | undefined
let autoAttempted = false
let disabled = false

function optedOut() {
  try { return localStorage.getItem(key) === 'off' } catch { return disabled }
}

function remember(off: boolean) {
  disabled = off
  try { localStorage.setItem(key, off ? 'off' : 'on') } catch { /* This tab still works. */ }
}

function publish(status: Status) {
  current = status
  changes.dispatchEvent(new Event('change'))
}

export function watchMcp(signal: AbortSignal, render: (status: Status) => void) {
  changes.addEventListener('change', () => render(current), { signal })
  render(current)
}

export const changingMcp = () => current.pending === 'connect' || current.pending === 'disconnect'
export const waitForMcp = () => request

async function query(action?: Action) {
  publish({ ...current, pending: action ?? 'check' })
  const client = noteClient(AbortSignal.timeout(action ? 45000 : 20000))
  return client.json<Binding>('/mcp', action && { action, confirm: true })
}

// The header and settings share both the probe and the resulting change.
// Closing one view must not cancel a Bot configuration already in flight.
export function refreshMcp(action?: Action) {
  if (request) return request
  if (action === 'disconnect') remember(true)
  request = (async () => {
    let result: Binding
    try {
      result = await query(action)
      if (!action && result.state === 'disconnected' && !result.hint && !autoAttempted && !optedOut()) {
        // A lost mutation response is never a reason to replay it on the next check.
        autoAttempted = true
        result = await query('connect')
      }
      if (action === 'connect' && result.state === 'connected') remember(false)
    } catch (error) {
      result = { state: 'unavailable', hint: error instanceof Error && 'status' in error
        ? error.message : '无法确认 Note MCP 状态，请重新检测。' }
    }
    request = undefined
    publish(result)
  })()
  return request
}
