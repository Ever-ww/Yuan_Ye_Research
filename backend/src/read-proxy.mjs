import { createPythonService, workerJSON } from './python-proxy.mjs'
import { diagnose } from './yy/diagnostics.mjs'

function paperProvider(worker, events) {
  let noteRevision = 0
  const flush = () => events.provider('note.paper.presence')?.()
  async function request(path, body, timeout) {
    const { port, token } = await worker.ready
    return workerJSON(port, '/_yy/papers' + path, {
      headers: { 'x-yy-read-token': token, 'x-yy-control': '1' }, body, timeout,
    })
  }
  function eventPath(id, seq) {
    if (!/^[a-f0-9]{32}$/.test(id) || !Number.isSafeInteger(seq) || seq < 1) throw Error('Invalid paper event')
    return '/' + id + '/' + seq
  }
  return {
    get noteRevision() { return noteRevision },
    listLinks: after => request('/links' + (after ? '?after=' + encodeURIComponent(after) : '')),
    async syncLinks(libraryId, changes) {
      const result = await request('/links', { libraryId, changes })
      if (result.changed) noteRevision++
    },
    list: after => request('?after=' + (Number.isSafeInteger(after) ? after : 0) + '&limit=20'),
    get: (id, seq) => request(eventPath(id, seq)),
    verifyQuotes: (id, seq, body) => request(eventPath(id, seq) + '/verify-quotes', body, 120000),
    update: (id, seq, metadata) => request(eventPath(id, seq), metadata),
    progress: (id, seq, body) => request(eventPath(id, seq) + '/progress', body),
    async enqueue(uid, { since, botId }, includeCitations = false, summaryOnly = false) {
      await flush()
      return request('/request/' + uid, { since: since ?? null, botId, includeCitations, summaryOnly })
    },
    backfill: settings => request('/backfill', settings),
    async nextHistorical({ since, botId }) {
      await flush()
      return request('/backfill/next', { since: since ?? null, botId })
    },
  }
}

export function createReadService(events) {
  const summary = /^\/api\/read\/items\/([a-f0-9]{32})\/summarize$/
  const availability = '/api/read/paper-subscription'
  const automatic = '/api/read/auto-summary'
  return createPythonService('read', path => path === '/api/read/files' ? 101 * 1024 * 1024 : 256 * 1024, undefined, {
    matches: path => path === availability || path === automatic || summary.test(path),
    limit: 128,
    async handle(req, res) {
      function send(code, data) {
        res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(data))
      }
      const path = req.url.split('?')[0]
      if (path === availability) {
        if (req.method !== 'GET') return send(405, {detail:'只支持查询订阅状态。'})
        return send(200, {available: !!events?.provider('read.paper.subscriber') && !!events?.provider('read.paper.created')})
      }
      const provider = events?.provider('read.paper.created')
      if (path === automatic && req.method === 'GET') {
        try {
          const saved = await provider.backfill()
          const target = events.provider('read.paper.subscriber')
          return send(200, {
            enabled: saved.enabled, available: !!target,
            changed: !!target && saved.enabled && saved.botId !== target.botId,
            needsCitationConsent: !!saved.needsCitationConsent,
            noteRevision: provider.noteRevision,
            ...events.provider('read.paper.activity')?.(),
          })
        } catch { return send(503, {detail:'暂时无法读取小记自动补全设置。'}) }
      }
      if (req.method !== 'POST') return send(405, {detail:'请确认后提交。'})
      let body
      try {
        let raw = ''
        for await (const chunk of req) raw += chunk
        body = JSON.parse(raw)
      } catch { return send(422, {detail:'无法读取确认信息。'}) }
      const target = events?.provider('read.paper.subscriber')
      if (path === automatic) {
        if (body?.confirm !== true || typeof body.enabled !== 'boolean' ||
            (body.enabled ? body.includeCitations !== true || Object.keys(body).length !== 3 : Object.keys(body).length !== 2))
          return send(422, {detail:'请确认自动补全包括为已有摘要的论文补充引用。'})
        if (!provider || (body.enabled && !target))
          return send(409, {detail:'请先在 Note 创建小记并开启「Read 新论文摘要」。'})
        try {
          const saved = await provider.backfill({ enabled: body.enabled, botId: body.enabled ? target.botId : null })
          if (saved.enabled) events.publish('read.paper.created')
          return send(200, { enabled: saved.enabled })
        } catch { return send(503, {detail:'未能确认自动补全设置，请重新检查。'}) }
      }
      if (body?.confirm !== true || Object.keys(body).some(key => !['confirm','includeCitations','summaryOnly'].includes(key)) ||
          (Object.hasOwn(body, 'summaryOnly') && (body.summaryOnly !== true || body.includeCitations === true)) ||
          (Object.hasOwn(body, 'includeCitations') && typeof body.includeCitations !== 'boolean'))
        return send(422, {detail:'请确认将论文交给小记。'})
      if (!target || !provider)
        return send(409, {detail:'请启动 Note，并在「小记自动化」中确认已开启 Read 新论文摘要。'})
      try {
        const result = await provider.enqueue(summary.exec(path)[1], target, body.includeCitations === true, body.summaryOnly === true)
        if (result.noteState === 'waiting') events.publish('read.paper.created')
        send(200, result)
      } catch (error) {
        send(error.status === 404 ? 404 : 409, {detail:'未能确认提交，请检查论文和小记任务状态。'})
      }
    },
    started(worker) {
      if (!events) return
      worker.listen(line => {
        if (line === '{"event":"read.paper.created"}') diagnose('read', 'paper.created')
        else if (line !== '{"event":"read.paper.restored"}') return
        events.publish('read.paper.created')
      })
      return events.provide('read.paper.created', paperProvider(worker, events))
    },
  })
}
