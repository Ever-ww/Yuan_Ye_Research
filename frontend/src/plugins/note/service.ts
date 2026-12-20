export const noteOrigin = 'http://127.0.0.1:6772'
const endpoint = '/api/yy/services/note'

// Querying Write's project list while idle would start its worker. Only share
// active project names and IDs with the embedded Note application.
export async function activeProjects(signal: AbortSignal) {
  const options = { cache: 'no-store', redirect: 'error', signal } as const
  const status = await fetch('/api/yy/services/write', options)
  if (!status.ok || (await status.json()).state !== 'running') return []
  const response = await fetch('/api/write/projects', options)
  if (!response.ok) return []
  const items: unknown = await response.json()
  if (!Array.isArray(items)) return []
  return items.flatMap(item =>
    item?.kind === 'project' && item.deleted === false && !item.recoveryPending &&
    typeof item.name === 'string' && item.name.trim() && typeof item.id === 'string' &&
    /^[0-9a-f]{32}$/.test(item.id) ? [{ id: item.id, name: item.name }] : [])
}

// Only YY may attest to the listener. Never navigate to an address returned by a failed probe.
export async function ensureNote(signal: AbortSignal, mode: 'visit' | 'retry' | 'check') {
  const check = AbortSignal.any([signal, AbortSignal.timeout(60000)])
  let start = false
  let submitted = false
  for (;;) {
    const response = await fetch(endpoint, {
      cache: 'no-store', redirect: 'error', signal: check,
      ...(start && {
        method: 'POST',
        headers: { 'X-YY-Action': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'start' }),
      }),
    })
    const status = await response.json().catch(() => null)
    check.throwIfAborted()
    if (response.ok && status?.state === 'running') {
      if (status.address !== new URL(noteOrigin).host) throw Error('无法确认 Note 后台地址。')
      return
    }
    // Another YY tab can already be starting this instance.
    if ((response.ok || response.status === 409) && ['starting', 'restarting'].includes(status?.state)) {
      await new Promise(resolve => setTimeout(resolve, 350))
      check.throwIfAborted()
      start = false
      continue
    }
    if (response.ok && !submitted && (
      mode === 'visit' && status?.state === 'idle' ||
      mode === 'retry' && ['idle', 'stopped', 'error'].includes(status?.state)
    )) {
      submitted = start = true
      continue
    }
    throw Error(status?.detail || (['idle', 'stopped'].includes(status?.state)
      ? '请先启动 Note 后台。' : '无法连接 Note，请检查后台状态。'))
  }
}

export function noteProblem(error: unknown) {
  return error instanceof Error && error.name === 'Error'
    ? error.message : '无法确认 Note 后台状态，请稍后重试。'
}
