import { createPythonService } from './python-proxy.mjs'
import { diagnose, traceHeaders } from './yy/diagnostics.mjs'

function paperProvider(worker) {
  async function request(path, body) {
    const { port, token } = await worker.ready
    const response = await fetch('http://127.0.0.1:' + port + '/_yy/papers' + path, {
      headers: { 'x-yy-read-token': token, 'x-yy-control': '1', 'content-type': 'application/json', ...traceHeaders() },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
      redirect: 'error', signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) throw Object.assign(Error('Read 暂未提供此事件。'), { status: response.status })
    return response.json()
  }
  function eventPath(id, seq) {
    if (!/^[a-f0-9]{32}$/.test(id) || !Number.isSafeInteger(seq) || seq < 1) throw Error('Invalid paper event')
    return '/' + id + '/' + seq
  }
  return {
    list: after => request('?after=' + (Number.isSafeInteger(after) ? after : 0) + '&limit=20'),
    get: (id, seq) => request(eventPath(id, seq)),
    update: (id, seq, metadata) => request(eventPath(id, seq), metadata),
  }
}

export function createReadService(events) {
  return createPythonService('read', path => path === '/api/read/files' ? 101 * 1024 * 1024 : 256 * 1024, undefined, {
    started(worker) {
      if (!events) return
      worker.listen(line => {
        if (line !== '{"event":"read.paper.created"}') return
        diagnose('read', 'paper.created')
        events.publish('read.paper.created')
      })
      return events.provide('read.paper.created', paperProvider(worker))
    },
  })
}
