export function sideClient<StreamEvent extends {type:string}>(base: string, signal: AbortSignal, failure: string, session?: string) {
  async function request(operation = '', body?: object) {
    const response = await fetch(base + operation + (session ? '?session=' + encodeURIComponent(session) : ''), {
      cache: 'no-store', redirect: 'error', signal,
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-YY-Action': '1' },
        body: JSON.stringify(body) }),
    })
    if (!response.ok) {
      const error = await response.json().catch(() => ({}))
      throw Object.assign(Error(error?.detail || error?.hint || failure), { status: response.status })
    }
    return response
  }
  async function send(body: object, accept: (event: StreamEvent) => void) {
    const response = await request('/send', body)
    if (!response.body || !response.headers.get('Content-Type')?.startsWith('application/x-ndjson')) throw Error()
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let pending = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        const lines = (pending + (value ?? '')).split('\n')
        pending = done ? '' : lines.pop()!
        for (const line of lines) {
          if (!line.trim()) continue
          const event: StreamEvent = JSON.parse(line)
          accept(event)
          if (event.type === 'done' || event.type === 'error') return
        }
        if (done) throw Error()
      }
    } finally {
      reader.releaseLock()
    }
  }
  async function json<T>(operation: string, body?: object): Promise<T> {
    return (await request(operation, body)).json()
  }
  return { send, json }
}
