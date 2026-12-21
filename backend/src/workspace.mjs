import { createWriteService } from './write-proxy.mjs'
import { createOrcaService } from './orca/service.mjs'
import { createReadService } from './read-proxy.mjs'
import { createNoteService } from './note/service.mjs'
import { createSkillsService } from './skills-proxy.mjs'
import { EventEmitter } from 'node:events'
import { diagnose, flushLogs, observeRequest } from './yy/diagnostics.mjs'

// Per-host event delivery. Providers expose operations, never worker addresses,
// tokens or browser-controlled destinations. Late subscribers can catch up.
export function workspaceEvents() {
  const events = new EventEmitter()
  const providers = new Map()
  return {
    publish: topic => events.emit(topic),
    subscribe(topic, handler) {
      events.on(topic, handler)
      return () => events.off(topic, handler)
    },
    provide(topic, provider) {
      providers.set(topic, provider)
      events.emit(topic)
      return () => { if (providers.get(topic) === provider) providers.delete(topic) }
    },
    provider: topic => providers.get(topic),
  }
}

export function createWorkspaceMiddleware({ services } = {}) {
  const events = workspaceEvents()
  services ??= [createNoteService(events), createSkillsService(), createWriteService(), createReadService(events), createOrcaService()]
  diagnose('host', 'workspace.ready', { count: services.length })
  let closing

  function middleware(request, response, next) {
    return observeRequest(request, response, () => handle(request, response, next))
  }
  function handle(request, response, next) {
    // Keep the workspace off the retired client origin, which may still hold pairing data.
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(request.headers.host)) {
      // A non-empty plain-text response keeps Chromium from substituting a browser error page.
      response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Forbidden')
      return
    }
    // Older checkouts may still have a generated client. Do not serve it or fall back to the shell.
    if (/^\/(?:(?:public\/)?agent-web|web-index\.html)(?:[/?]|$)/i.test(request.url)) {
      response.writeHead(404).end()
      return
    }
    if (closing) return response.writeHead(503).end()
    if (request.url === '/api/yy/health') {
      response.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' })
      response.end('{"app":"yy-research","version":1}')
      return
    }
    let index = 0
    function dispatch() {
      const service = services[index++]
      return service ? service(request, response, dispatch) : next()
    }
    return dispatch()
  }
  async function shutdown() {
    // Let Read revoke its optional live viewer before stopping the local Orca server.
    let failed = false
    for (const service of services) {
      try { await service.shutdown?.() } catch (error) {
        failed = true
        diagnose(service.serviceName ?? 'host', 'service.shutdown.error', { error }, 'error')
      }
    }
    diagnose('host', 'workspace.shutdown', { ok: !failed }, failed ? 'error' : 'info')
    await flushLogs()
    if (failed) throw new Error('部分后台服务未能确认已退出，请检查运行状态。')
  }
  middleware.shutdown = () => (closing ??= shutdown())
  return middleware
}
