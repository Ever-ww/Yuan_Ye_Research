// Local diagnostics only. Never serialize arbitrary request, exception or RPC data.
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { constants, lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const services = new Set(['host', 'orca', 'read', 'write', 'note', 'skills'])
const levels = ['debug', 'info', 'warn', 'error', 'off']
const context = new AsyncLocalStorage()
const maxFile = 5 * 1024 * 1024
const maxTotal = 50 * 1024 * 1024
const age = 14 * 86400000
const sinks = new Map()
const numbers = new Set(['port', 'workerPid', 'durationMs', 'status', 'requests', 'exitCode', 'count', 'bytes', 'tools', 'images'])
const flags = new Set(['busy', 'live', 'installed', 'downloaded', 'running', 'available', 'owned', 'aborted', 'dispatched',
  'ok', 'enabled', 'supported', 'stream', 'review', 'frozen', 'headersSent', 'recheck'])
const operations = new Set('start stop restart install download detect save run retry connect disconnect check create status pair switch-and-pair'.split(' '))
const rpcMethods = new Set(('bots.list bots.chats bots.agentChoices bots.session.start bots.skillProjects.scan ' +
  'bots.tools.add bots.tools.details bots.tools.list bots.tools.remove automation.create automation.list ' +
  'automation.runNow automation.runs automation.show automation.update aiVault.listSessions agentSession.cancel ' +
  'agentSession.commands agentSession.history agentSession.modelCatalog agentSession.options agentSession.send ' +
  'agentSession.setOption agentSessionAttachment.uploadStart agentSessionAttachment.uploadCommit ' +
  'agentSessionAttachment.uploadAppend agentSessionAttachment.uploadAbort pairing.createOffer pairing.revokeDevice ' +
  'preflight.installedAgents settings.getAgentLaunch status.get').split(' '))
const reasons = new Set(('EADDRINUSE EACCES EPIPE ENOENT EPERM ECONNREFUSED ECONNRESET ETIMEDOUT ENOSPC EIO EBUSY ' +
  'ERR_STREAM_PREMATURE_CLOSE ABORT_ERR UND_ERR_SOCKET UND_ERR_CONNECT_TIMEOUT UND_ERR_HEADERS_TIMEOUT ' +
  'unverified-listener pair-failed access-denied unsupported invalid-executable not-installed not-managed stop-failed ' +
  'desktop-failed desktop-close-failed ' +
  'invalid-installer download-failed install-failed start-failed detect-failed missing ambiguous paused unavailable ' +
  'selection images image_model upload no_session command_unavailable command_unknown changed pending transport ' +
  'context agent_timeout agent_failure steer send turn reply invalid busy settings stopped timeout bind ' +
  'probe library unsafe unconfirmed mismatch note refresh event').split(' '))

// Render only known API vocabulary. IDs, filenames, query strings and even
// unexpected unescaped text from malformed URLs never reach the sink.
const segments = new Set(('api yy services health uninstall orca status diagnostics desktop pair switch-and-pair download install start stop restart ' +
  'read write skills note agent create send commands answer options mcp new disconnect catalog automation activity steer ' +
  'read-notes review sessions session files folders items annotations ask delete highlight metadata pdf live providers ' +
  'clear clear-cache easyscholar rating complete summarize paper-subscription auto-summary paper-status discover save test settings translate translation-context close xiaoshi xiaoyi reset-chat projects assistant conversations ' +
  'build compile diff export file history import messages preview recovery sync previous finish recover recover-previous ' +
  'respond copy purge keep retry restore synctex upload sample sample.zip compilers search find replace citations ' +
  'bot-bindings bot-skills directory library binding cache cancel check github manage members previews remove reuse').split(' '))
const methods = new Set(['GET', 'POST', 'PATCH', 'DELETE', 'PUT', 'OPTIONS', 'HEAD'])
function routeOf(url) {
  return url.split('?', 1)[0].split('/', 10).map(part => !part || part === ':id' || segments.has(part) ? part : ':id').join('/')
}

function failure(error) {
  const fields = {}
  const type = error?.name
  fields.errorType = ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError', 'ListenerError',
    'ReferenceError', 'DOMException', 'AggregateError'].includes(type) ? type : 'Error'
  const reason = [error?.code, error?.cause?.code, error?.message].find(value => reasons.has(value))
  if (reason) fields.reason = reason
  // Keep line/column in shipped code, never messages, arguments, absolute paths or snippets.
  const frames = []
  if (typeof error?.stack === 'string' && !/[\r\n]/.test(error.message)) {
    for (const line of error.stack.split('\n').slice(1, 16)) {
      const match = /^\s+at .*(?:backend\/src|scripts)\/((?:[\w-]+\/)*[\w.-]+\.[cm]?js:\d+:\d+)\)?$/.exec(line.replaceAll('\\', '/'))
      if (match) frames.push(match[1])
      if (frames.length === 6) break
    }
  }
  if (frames.length) fields.frames = frames
  return fields
}

async function regular(path) {
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.nlink !== 1) throw Error('unsafe diagnostic file')
    return stat
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function prune({ dir, prefix, path }) {
  const pattern = new RegExp('^' + prefix + '-\\d+\\.jsonl(?:\\.[123])?$')
  const files = []
  for (const name of await readdir(dir)) {
    if (!pattern.test(name)) continue
    const other = join(dir, name)
    if (other === path) continue
    const stat = await regular(other).catch(() => null)
    if (stat) files.push({ other, stat })
  }
  // Leave room for the active file. Never touch another live process's current stream.
  let bytes = maxFile
  for (const { other, stat } of files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)) {
    if (Date.now() - stat.mtimeMs > age || bytes + stat.size > maxTotal) {
      const pid = Number(/-(\d+)\.jsonl$/.exec(other)?.[1])
      if (pid > 0 && pid !== process.pid) {
        try { process.kill(pid, 0); continue } catch (e) { if (e.code !== 'ESRCH') continue }
      }
      await rm(other).catch(() => {})
    } else bytes += stat.size
  }
}

async function write(sink) {
  const { dir, path } = sink
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!(await lstat(dir)).isDirectory()) throw Error('unsafe diagnostic directory')
  if (!sink.checked || Date.now() - sink.checked > 3600000) {
    await prune(sink)
    sink.checked = Date.now()
  }
  while (sink.queue.length) {
    const data = sink.queue.splice(0, 64).join('')
    const stat = await regular(path)
    if (stat && (stat.size + Buffer.byteLength(data) > maxFile || Date.now() - stat.mtimeMs > age)) {
      await regular(path + '.3')
      for (let i = 3; i > 0; i--) {
        const prev = i === 1 ? path : path + '.' + (i - 1)
        if (await regular(prev)) await rename(prev, path + '.' + i)
      }
      await prune(sink)
    }
    const file = await open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT |
      (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0), 0o600)
    try {
      const info = await file.stat()
      if (info.isFile() && info.nlink === 1) await file.writeFile(data)
    } finally { await file.close() }
  }
}

function drain(sink) {
  sink.task = write(sink).catch(() => {
    sink.queue.length = 0
    sink.retryAfter = Date.now() + 60000
    console.warn('[YY] 无法写入诊断日志，请检查 YY_LOG_DIR 的写入权限和磁盘空间。')
  }).finally(() => {
    sink.task = undefined
    if (sink.queue.length) drain(sink)
  })
}

export async function flushLogs() {
  for (const sink of sinks.values()) while (sink.task) await sink.task
}

export function diagnose(service, event, fields = {}, level = 'info') {
  try {
    const threshold = levels.indexOf(process.env.YY_LOG_LEVEL?.trim().toLowerCase())
    if (levels.indexOf(level) < (threshold < 0 ? 1 : threshold) || !services.has(service) ||
        !/^[a-z][a-z0-9._-]{0,63}$/.test(event)) return
    const dir = process.env.YY_LOG_DIR ? resolve(process.env.YY_LOG_DIR)
      : join(process.env.LOCALAPPDATA || join(homedir(), '.local', 'state'), 'YY-Research', 'Logs')
    const prefix = service === 'host' ? 'host' : service + '-host'
    const path = join(dir, prefix + '-' + process.pid + '.jsonl')
    if (!sinks.has(path)) sinks.set(path, { path, dir, prefix, queue: [] })
    const sink = sinks.get(path)
    if (Date.now() < sink.retryAfter || sink.queue.length >= 1024) return
    const record = { ts: new Date().toISOString(), level, service, event, pid: process.pid,
      requestId: context.getStore() }
    for (const [key, value] of Object.entries(fields)) {
      if (numbers.has(key) && Number.isSafeInteger(value)) record[key] = value
      if (flags.has(key) && typeof value === 'boolean') record[key] = value
      if (key === 'action' && operations.has(value)) record.action = value
      if (key === 'rpc' && rpcMethods.has(value)) record.rpc = value
      if (key === 'method' && methods.has(value)) record.method = value
      if (key === 'route' && typeof value === 'string') record.route = routeOf(value)
      if (key === 'error' && value != null) Object.assign(record, failure(value))
    }
    sink.queue.push(JSON.stringify(record) + '\n')
    if (!sink.task) drain(sink)
  } catch { /* Diagnostics never block an operation or leak the failed entry. */ }
}

export function withTrace(fn) {
  return context.run(randomBytes(16).toString('hex'), fn)
}

export function withoutTrace(fn) {
  return context.exit(fn)
}

// Log the operation name and timing, never arguments or returned data.
export function traceRpc(service, call) {
  return async (rpc, ...args) => {
    const started = Date.now()
    try {
      const result = await call(rpc, ...args)
      diagnose(service, 'orca.rpc.done', { rpc, durationMs: Date.now() - started }, 'debug')
      return result
    } catch (error) {
      diagnose(service, 'orca.rpc.error', { rpc, durationMs: Date.now() - started, error }, 'warn')
      throw error
    }
  }
}

export function traceHeaders() {
  const id = context.getStore()
  return id ? { 'x-yy-request-id': id } : {}
}

export function observeRequest(req, res, handle) {
  if (!req.url?.startsWith('/api/') || !res.once) return handle()
  return withTrace(() => {
    const route = routeOf(req.url)
    const [, , name, resource, plugin] = route.split('/')
    const target = name === 'yy' && resource === 'services' ? plugin : name
    const service = services.has(target) ? target : 'host'
    const method = req.method
    const started = Date.now()
    res.setHeader('X-YY-Request-Id', context.getStore())
    // EventEmitter callbacks may run in the worker socket's async context.
    const complete = AsyncLocalStorage.bind(() => {
      const aborted = !res.writableFinished
      const status = res.headersSent ? res.statusCode : 0
      const durationMs = Date.now() - started
      const poll = method === 'GET' && /\/(status|health|activity|sync|agent|services\/\w+)$/.test(route)
      const level = status >= 500 ? 'error' : aborted || status >= 400 ? 'warn' : poll && durationMs < 1500 ? 'debug' : 'info'
      diagnose(service, aborted ? 'http.aborted' : 'http.done', { method, route, status, durationMs }, level)
    })
    res.once('close', complete)
    diagnose(service, 'http.start', { method, route }, 'debug')
    const failed = error => {
      diagnose(service, 'http.exception', { method, route, error, headersSent: res.headersSent }, 'error')
      if (!res.destroyed && !res.headersSent) res.writeHead(500, { 'Cache-Control': 'no-store' }).end()
      else if (!res.destroyed) res.destroy()
    }
    try {
      const value = handle()
      return value?.catch ? value.catch(failed) : value
    } catch (error) { failed(error) }
  })
}
