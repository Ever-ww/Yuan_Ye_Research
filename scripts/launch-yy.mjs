import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sirv from 'sirv'
import { createWorkspaceMiddleware } from '../backend/src/workspace.mjs'
import { observeInstallations } from '../backend/src/yy/installation.mjs'
import { diagnose, flushLogs } from '../backend/src/yy/diagnostics.mjs'
import control from '../backend/src/yy/workspace-control.cjs'

const host = '127.0.0.1'
const port = Number(process.env.YY_PORT || 5173)
const origin = 'http://' + host + ':' + port
const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const desktop = process.env.YY_DESKTOP_CHILD === '1'

async function existingWorkspace() {
  try {
    const response = await fetch(origin + '/api/yy/health', {
      redirect: 'error', signal: AbortSignal.timeout(2500),
    })
    const data = await response.json()
    if (!response.ok || data.app !== 'yy-research' || data.version !== 1) return
    const instance = response.headers.get('x-yy-instance')
    if (desktop && !await control.workspaceControl(port, instance).verify()) return
    return { type: 'ready', owned: false, instance }
  } catch {
    // A port match or HTTP response alone never authorizes desktop shutdown.
  }
}

function openWorkspace() {
  console.log('YY-Research  ' + origin)
  if (process.env.YY_NO_OPEN === '1' || process.platform !== 'win32') return
  const explorer = join(process.env.SystemRoot, 'explorer.exe')
  const browser = spawn(explorer, [origin], { windowsHide: true, detached: true, stdio: 'ignore' })
  browser.on('error', () => console.log('请在浏览器打开 ' + origin))
  browser.unref()
}

const server = createServer()
let middleware
let exiting = false
async function closeWorkspace() {
  if (exiting) return 1
  exiting = true
  const closed = new Promise(resolve => server.close(resolve))
  server.closeAllConnections()
  let code = process.exitCode ?? 0
  try {
    if (middleware) {
      await middleware.shutdown()
      console.log('YY 已退出。')
    }
  } catch (error) {
    code = 1
    console.error(error.message)
  }
  await closed
  await flushLogs()
  return code
}

async function shutdown() {
  if (exiting) return
  // An independent install wizard or download may still have pipes open.
  process.exit(await closeWorkspace())
}

async function start() {
  if (!existsSync(join(dist, 'index.html'))) {
    diagnose('host', 'workspace.assets.missing', {}, 'error')
    console.error('YY 网页缺失，请重新解压完整的 Windows 包。')
    return { type: 'error', code: 'ASSETS_MISSING' }
  }
  try {
    server.listen(port, host)
    await once(server, 'listening')
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error
    const existing = await existingWorkspace()
    if (existing) {
      diagnose('host', 'workspace.reused', { port })
      return existing
    }
    diagnose('host', 'workspace.listen.error', { error, port }, 'error')
    console.error('端口 ' + port + ' 已被其他程序占用。')
    return { type: 'error', code: 'EADDRINUSE' }
  }
  if (exiting) return
  // Only the process that bound the port creates or shuts down local services.
  const serve = sirv(dist, { dev: true, etag: true, extensions: [] })
  middleware = createWorkspaceMiddleware({ exit: shutdown })
  control.exposeWorkspace(server, middleware, closeWorkspace, code => process.exit(code))
  server.on('request', (request, response) => {
    if (![host + ':' + port, 'localhost:' + port].includes(request.headers.host)) {
      response.writeHead(403).end()
      return
    }
    middleware(request, response, () => {
      if (request.url === '/') request.url = '/index.html'
      serve(request, response)
    })
  })
  diagnose('host', 'workspace.listening', { port })
  void observeInstallations()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(signal, shutdown)
  return { type: 'ready', owned: true }
}

if (desktop) {
  // The parent can disappear while Node is loading modules or probing a busy port.
  if (!process.connected) process.exit(0)
  process.once('disconnect', shutdown)
  process.on('message', async message => {
    if (message?.type === 'shutdown') void shutdown()
    if (message?.type === 'check-close' && Number.isSafeInteger(message.id)) {
      let status = 'ERROR'
      try { if (!exiting && middleware) status = await middleware.closeStatus() } catch {}
      if (process.connected && !exiting) {
        process.send({ type: 'close-status', id: message.id, status }, () => {})
      }
    }
  })
}

const status = await start().catch(error => {
  diagnose('host', 'workspace.listen.error', { error, port }, 'error')
  console.error(error.message)
  return { type: 'error', code: 'START_FAILED' }
})
if (!exiting) {
  if (status.type === 'error') process.exitCode = 1
  if (desktop) {
    // Wait for the IPC write before exiting a probe that owns no server.
    const failed = !process.connected || await new Promise(resolve => process.send(status, resolve))
    if (failed || !status.owned) await shutdown()
  } else if (status.type === 'ready') {
    openWorkspace()
    if (status.owned) {
      console.log('关闭此窗口或按 Ctrl+C 可退出 YY，同时停止本次启动的后台。')
      console.log('关闭网页不会停止服务。退出前请保存工作并等待任务完成。')
    }
  } else {
    await shutdown()
  }
}
