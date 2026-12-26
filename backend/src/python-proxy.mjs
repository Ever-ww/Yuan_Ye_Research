import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { parseEnv } from 'node:util'
import { fileURLToPath } from 'node:url'
import { noteReader, skillPaths } from './skill-paths.mjs'
import { diagnose, traceHeaders, withoutTrace } from './yy/diagnostics.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const source = join(root, 'backend', 'src')
const portable = join(root, 'runtime', 'yy-read', 'yy-read.exe')
const venv = join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
const variables = /^YY_READ_(LIBRE|DEEPL|OLLAMA|OPENAI)_(KEY|URL|MODELS)$/

class ListenerError extends Error {}

function startService(name, startupError) {
  const write = name === 'write'
  const prefix = 'YY_' + name.toUpperCase()
  const frozen = existsSync(portable)
  if (!frozen && !existsSync(venv)) {
    diagnose(name, 'worker.runtime.missing', {}, 'error')
    throw new Error(startupError)
  }
  const paths = skillPaths()
  const data = name === 'read'
    ? resolve(process.env[prefix + "_DATA"] || join(process.env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'YY-Research', 'Read'))
    : paths[name]
  const config = join(data, 'translation.env')
  const env = { ...process.env }
  const reader = noteReader()
  if (reader && (write || name === 'read')) env.YY_NOTE_DATA = reader.vault
  if (name === 'read') {
    env.YY_SHARED_SKILLS_DATA = process.env.YY_READ_DATA && !env.YY_SHARED_SKILLS_DATA &&
      !env.YY_SKILLS_DATA && !env.YY_WRITE_DATA ? join(data, 'yy-skills', 'library') : paths.library
  }
  if (write || name === 'skills') {
    env.YY_SHARED_SKILLS_DATA = paths.library
    env.YY_WRITE_DATA = paths.write
    env.YY_SKILLS_DATA = paths.skills
  }
  // Only allow provider options from this file, never executable paths or arbitrary child settings.
  const tex = join(root, '.cache', 'TinyTeX', 'bin', 'windows')
  if (write && process.platform === 'win32' && existsSync(join(tex, 'pdflatex.exe'))) {
    const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') || 'PATH'
    env[key] = [env[key], tex].filter(Boolean).join(delimiter)
  }
  if (name === 'read' && existsSync(config)) {
    const values = parseEnv(readFileSync(config, 'utf8'))
    for (const [name, value] of Object.entries(values)) {
      if (variables.test(name)) env[name] ??= value
    }
  }
  return launchPythonWorker(name, startupError, {
    executable: frozen ? portable : venv, args: frozen ? (name === 'read' ? [] : ['--' + name]) : undefined,
    env: { ...env, YY_NODE: process.execPath }, data,
  })
}

const serviceLabel = name => name[0].toUpperCase() + name.slice(1)

// The process protocol is shared. Each service can supply an isolated interpreter and environment.
export function launchPythonWorker(name, startupError, { executable, args, env, data }) {
  const started = Date.now()
  let stopping = false
  const prefix = 'YY_' + name.toUpperCase()
  const token = randomBytes(32).toString('hex')
  if (env.YY_LOG_DIR) env = { ...env, YY_LOG_DIR: resolve(env.YY_LOG_DIR) }
  const child = spawn(executable, args ?? ['-E', '-s', '-B', '-m', name], {
    cwd: source, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...env, [prefix + "_DATA"]: data, [prefix + "_TOKEN"]: token },
  })
  child.stdin.on('error', () => {}) // May close concurrently with a failed startup.
  const closed = new Promise(resolve => child.once('close', resolve))
  const workerPid = child.pid
  diagnose(name, 'worker.spawn', { workerPid, frozen: executable.endsWith('.exe') && !executable.endsWith('python.exe') })
  child.once('close', exitCode => withoutTrace(() => {
    const ok = stopping && exitCode === 0
    diagnose(name, 'worker.exit', { exitCode, ok, workerPid, durationMs: Date.now() - started }, ok ? 'info' : 'warn')
  }))
  let notify
  const ready = new Promise((resolve, reject) => {
    let failure = new Error(startupError)
    const timer = setTimeout(() => {
      diagnose(name, 'worker.start.timeout', { workerPid, durationMs: Date.now() - started }, 'error')
      child.kill()
      reject(new Error(startupError))
    }, 25000)
    const lines = createInterface({ input: child.stdout })
    lines.once('line', line => {
      clearTimeout(timer)
      try {
        const { port, error } = JSON.parse(line)
        if (Number.isInteger(port) && port > 0 && port <= 65535) {
          if (error === 'bind') {
            diagnose(name, 'worker.bind.error', { workerPid, port }, 'error')
            // Let the failed worker exit before exposing a retry to the user.
            failure = new ListenerError(serviceLabel(name) + ' 无法启动，127.0.0.1:' + port +
              ' 已被占用或不可用。请检查端口后重新启动服务。')
            return
          }
          if (!error) {
            diagnose(name, 'worker.ready', { workerPid, port, durationMs: Date.now() - started })
            lines.on('line', message => {
              if (notify && message.length <= 128) withoutTrace(() => notify(message))
            })
            return resolve({ port, token, name })
          }
        }
      } catch { /* Invalid startup output. */ }
      diagnose(name, 'worker.invalid.handshake', { workerPid }, 'error')
      child.kill()
      reject(new Error(startupError))
    })
    child.once('error', error => {
      diagnose(name, 'worker.process.error', { workerPid, error }, 'error')
      reject(error)
    })
    closed.then(() => { clearTimeout(timer); reject(failure) })
  })
  return {
    ready, closed,
    listen(handler) { notify = handler },
    async stop() {
      stopping = true
      diagnose(name, 'worker.stop', { workerPid })
      child.stdin.end()
      const timer = setTimeout(() => {
        diagnose(name, 'worker.stop.timeout', { workerPid }, 'warn')
        child.kill()
      }, 4500)
      try { return await closed } finally { clearTimeout(timer) }
    },
  }
}

function reply(response, code, data) {
  if (response.destroyed) return
  if (response.headersSent) return response.destroy()
  response.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  response.end(JSON.stringify(data))
}

const fail = (response, code, detail) => reply(response, code, { detail })

// Keep worker credentials and paper data on loopback even when Node's
// environment proxy is enabled. No redirects or browser-supplied destinations.
export function workerJSON(port, path, { body, headers, timeout = 10000, discard = false } = {}) {
  const data = body === undefined ? undefined : JSON.stringify(body)
  const outgoing = { ...traceHeaders(), ...headers }
  if (data) Object.assign(outgoing, { 'content-type':'application/json', 'content-length':Buffer.byteLength(data) })
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: '127.0.0.1', port, path, agent: false, method: data ? 'POST' : 'GET',
      headers: outgoing, signal: AbortSignal.timeout(timeout),
    }, response => {
      response.on('error', reject)
      const status = response.statusCode
      if (status < 200 || status >= 300) {
        response.resume()
        return reject(Object.assign(Error('本机服务请求失败。'), { status }))
      }
      if (discard) {
        response.resume()
        return resolve()
      }
      let result = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { result += chunk })
      response.on('end', () => {
        try { resolve(JSON.parse(result)) } catch { reject(Error('本机服务响应无效。')) }
      })
    })
    request.on('error', reject)
    request.end(data)
  })
}

// This route is outside the browser's /api/<name>/ prefix. Never proxy the
// control header or let the browser supply a process, port, token or URL.
function inspectWorker({ port, token, name }, confirmLive) {
  const prepare = confirmLive !== undefined
  const data = prepare ? JSON.stringify({ confirmLive }) : undefined
  const headers = { ['x-yy-' + name + '-token']: token, 'x-yy-control': '1', ...traceHeaders() }
  if (prepare) Object.assign(headers, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) })
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: '127.0.0.1', port, path: '/_yy/service', method: prepare ? 'POST' : 'GET',
      headers, agent: false, signal: AbortSignal.timeout(prepare ? 95000 : 3000),
    }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('error', reject)
      res.on('data', chunk => { body += chunk })
      res.on('end', () => {
        try {
          const { live, busy } = JSON.parse(body)
          if ([200, 409].includes(res.statusCode) && typeof live === 'boolean' && typeof busy === 'boolean') {
            return resolve({ live, busy, ok: res.statusCode === 200 })
          }
        } catch { /* Never expose Python errors or private response fields. */ }
        reject(new Error('无法确认后台状态。'))
      })
    })
    request.on('error', reject)
    request.end(data)
  })
}

function forward(req, res, { port, token, name }) {
  const headers = { ['x-yy-' + name + '-token']: token, ...traceHeaders() }
  const started = Date.now()
  const details = () => ({ port, route: req.url, durationMs: Date.now() - started, headersSent: res.headersSent })
  for (const key of ['content-type', 'content-length', 'range', 'if-range']) {
    if (req.headers[key]) headers[key] = req.headers[key]
  }
  const upstream = httpRequest({
    hostname: '127.0.0.1', port, path: req.url, method: req.method, headers, agent: false,
  }, reply => {
    diagnose(name, 'proxy.headers', { ...details(), status: reply.statusCode }, 'debug')
    const output = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' }
    for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition', 'etag', 'retry-after']) {
      if (reply.headers[key]) output[key] = reply.headers[key]
    }
    res.writeHead(reply.statusCode, output)
    reply.on('error', error => {
      if (!res.destroyed) diagnose(name, 'proxy.stream.error', { ...details(), error }, 'error')
      res.destroy()
    })
    reply.pipe(res)
  })
  upstream.setTimeout(['write','skills'].includes(name) ? 240000 : 75000, () => {
    diagnose(name, 'proxy.timeout', details(), 'error')
    upstream.destroy()
  })
  upstream.on('error', error => {
    if (!res.destroyed) diagnose(name, 'proxy.connection.error', { ...details(), error }, 'error')
    fail(res, 502, name + ' 服务连接中断，请重试。')
  })
  res.once('close', () => upstream.destroy())
  req.pipe(upstream)
}

// Each Python service belongs to the workspace. Its explicit stop applies to
// every tab, including cached panels sending delayed preload requests.
export function createPythonService(name, sizeLimit, launch = startService, local) {
  const label = serviceLabel(name)
  const path = '/api/yy/services/' + name
  const startupError = label + ' 服务未启动。源码版请运行 npm run setup:' + name + '，便携版请完整解压后重试。'
  const inUse = label + ' 正在处理请求，请等任务结束后再操作。'
  const unavailable = '暂时无法确认 ' + label + ' 后台状态，请稍后重试。'
  let state = 'idle', requests = 0
  let instance, operation, closing, error

  function status({ live = false, busy = false } = {}, detail = error) {
    return { state, busy: busy || requests > 0 || !!local?.busy?.(), live,
      ...(state === 'running' && { address: instance.address }), ...(detail && { detail }) }
  }

  async function inspect() {
    if (state !== 'running') return [200, status()]
    const current = instance
    try {
      const info = await inspectWorker(await current.ready)
      if (current === instance && state === 'running') return [200, status(info)]
    } catch (error) {
      diagnose(name, 'service.inspect.error', { error }, 'warn')
      if (current === instance && state === 'running') return [503, status({}, unavailable)]
    }
    return [200, status()]
  }

  async function change(action, confirmLive) {
    state = { start: 'starting', stop: 'stopping', restart: 'restarting' }[action]
    error = undefined
    if (instance) {
      const current = instance
      // Block new requests before checking the worker. It can still have tasks
      // detached from an earlier request and temporary devices to revoke.
      try {
        const info = await inspectWorker(await current.ready, confirmLive)
        if (current !== instance) throw new Error()
        if (!info.ok || info.live || info.busy) {
          diagnose(name, 'service.stop.blocked', { action, live: info.live, busy: info.busy, ok: info.ok }, 'warn')
          state = 'running'
          const detail = info.busy ? inUse : info.live && !confirmLive
            ? '请先确认断开 ' + label + ' 的实时连接。'
            : '未能撤销临时连接，请在 ' + label + ' 中检查连接后重试。'
          return [409, status(info, detail)]
        }
      } catch (error) {
        diagnose(name, 'service.prepare.error', { action, error }, 'error')
        state = instance ? 'running' : 'error'
        return [503, status({}, unavailable)]
      }
      // Wait for the previous process to exit before spawning its successor.
      if (await current.stop() !== 0) {
        state = 'error'
        error = label + ' 后台未正常退出，请检查后再启动。'
        return [503, status()]
      }
    }
    if (action === 'stop' || closing) {
      state = 'stopped'
      return [200, status()]
    }
    try {
      const current = launch(name, startupError)
      instance = current
      current.closed.then(() => {
        if (instance !== current) return
        instance = undefined
        if (state === 'running') {
          state = 'error'
          error = label + ' 后台意外退出，请重新启动。'
        }
      })
      const { port } = await current.ready
      if (current !== instance) throw new Error()
      // Publish only this process's loopback listener, never its private endpoint object.
      current.address = '127.0.0.1:' + port
      if (local?.started) {
        const release = await local.started(current)
        if (release) current.closed.then(release)
      }
      if (current !== instance) throw new Error()
      state = 'running'
      return [200, status()]
    } catch (cause) {
      diagnose(name, 'service.start.error', { action, error: cause }, 'error')
      state = 'error'
      error = cause instanceof ListenerError ? cause.message : startupError
      return [503, status()]
    }
  }

  function begin(action, confirmLive = false) {
    const started = Date.now()
    diagnose(name, 'service.change.start', { action })
    operation = change(action, confirmLive).then(result => {
      const [status] = result
      diagnose(name, 'service.change.done', { action, status, durationMs: Date.now() - started },
        status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info')
      return result
    }).finally(() => { operation = undefined })
    return operation
  }

  async function control(req, res) {
    if (req.method === 'GET') return reply(res, ...await inspect())
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
      return fail(res, 415, '请使用 JSON 格式。')
    }
    let body
    try {
      let raw = ''
      req.setEncoding('utf8')
      for await (const chunk of req) raw += chunk
      body = JSON.parse(raw)
    } catch { /* Reject malformed or incomplete requests. */ }
    if (!['start', 'stop', 'restart'].includes(body?.action) ||
        Object.keys(body).some(key => !['action', 'confirmLive'].includes(key)) ||
        (body.confirmLive !== undefined && typeof body.confirmLive !== 'boolean')) {
      return fail(res, 400, '请检查后台操作。')
    }
    if (res.destroyed) return
    if (closing) return fail(res, 503, 'YY 正在关闭。')
    const { action, confirmLive } = body
    if (operation || (state === 'error' && instance)) return reply(res, 409, status({}, '请等待当前操作完成。'))
    if (action === 'start' && state === 'running') return reply(res, ...await inspect())
    if (requests || local?.busy?.()) {
      diagnose(name, 'service.busy', { action, requests }, 'warn')
      return reply(res, 409, status({}, inUse))
    }
    return reply(res, ...await begin(action, confirmLive))
  }

  async function middleware(req, res, next) {
    const route = req.url.split('?')[0]
    const manage = route === path
    // A standalone app may expose a narrow host-side integration. Its own
    // document API remains private to the Python origin.
    const handled = local?.matches?.(route)
    if (!manage && !handled && (!sizeLimit || !route.startsWith('/api/' + name + '/'))) return next()
    const headers = req.headers
    const write = req.method !== 'GET'
    const origin = 'http://' + headers.host
    if ((headers.origin && headers.origin !== origin) ||
        (headers['sec-fetch-site'] && !['same-origin', 'none'].includes(headers['sec-fetch-site'])) ||
        (write && (headers.origin !== origin || headers['x-yy-action'] !== '1'))) {
      return fail(res, 403, '仅允许 YY 同源访问。')
    }
    const allowDelete = req.method === 'DELETE' && handled && local.allowDelete?.(route)
    if (req.method !== 'GET' && req.method !== 'POST' && (manage || (req.method !== 'PATCH' && !allowDelete))) {
      return fail(res, 405, '不支持此操作。')
    }
    const limit = manage ? 256 : !handled ? sizeLimit(route)
      : typeof local.limit === 'function' ? local.limit(route) : local.limit
    if (write && !headers['content-length']) return fail(res, 411, '缺少文件长度。')
    if (Number(headers['content-length']) > limit) return fail(res, 413, '请求内容超过大小限制。')
    if (closing) return fail(res, 503, 'YY 正在关闭。')
    if (manage) return control(req, res)
    if (handled && state !== 'running' && !local.onDemand?.(route)) return fail(res, 503, label + ' 后台尚未就绪。')
    if (state === 'stopped') return fail(res, 503, label + ' 后台已停止，请在插件管理中启动。')
    if (state === 'error') return fail(res, 503, error || unavailable)
    if (state === 'stopping' || state === 'restarting') return fail(res, 503, label + ' 后台正在切换，请稍后重试。')
    requests++
    res.once('close', () => { requests-- })
    try {
      if (state === 'idle') begin('start')
      if (state === 'starting') await operation
      if (state !== 'running' || closing) return fail(res, 503, error || unavailable)
      if (!res.destroyed && handled) return await local.handle(req, res, next)
      if (!res.destroyed) forward(req, res, await instance.ready)
    } catch (error) {
      diagnose(name, 'service.dispatch.error', { route, error }, 'error')
      fail(res, 503, startupError)
    }
  }
  middleware.serviceName = name
  middleware.uninstallStatus = async () => {
    const [code, info] = await inspect()
    if (code !== 200 || info.busy || operation || (instance && state !== 'running')) return 'BUSY'
    return info.live ? 'LIVE' : 'OK'
  }
  middleware.shutdown = (uninstall = false) => (closing ??= (async () => {
    await operation
    try { await local?.shutdown?.() } finally {
      if (instance && await instance.stop() !== 0 && uninstall) throw new Error(unavailable)
    }
    state = 'stopped'
  })())
  return middleware
}
