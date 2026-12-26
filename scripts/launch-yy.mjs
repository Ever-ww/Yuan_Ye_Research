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

const host = '127.0.0.1'
const port = Number(process.env.YY_PORT || 5173)
const origin = 'http://' + host + ':' + port
const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const desktop = process.env.YY_DESKTOP_CHILD === '1'

async function isWorkspaceRunning() {
  try {
    const response = await fetch(origin + '/api/yy/health', {
      redirect: 'error', signal: AbortSignal.timeout(2500),
    })
    const data = await response.json()
    return response.ok && data.app === 'yy-research' && data.version === 1
  } catch {
    return false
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
async function shutdown() {
  if (exiting) return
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
  // An independent install wizard or download may still have pipes open.
  process.exit(code)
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
    if (await isWorkspaceRunning()) {
      diagnose('host', 'workspace.reused', { port })
      return { type: 'ready', owned: false }
    }
    diagnose('host', 'workspace.listen.error', { error, port }, 'error')
    console.error('端口 ' + port + ' 已被其他程序占用。')
    return { type: 'error', code: 'EADDRINUSE' }
  }
  if (exiting) return
  // Only the process that bound the port creates or shuts down local services.
  const serve = sirv(dist, { dev: true, etag: true, extensions: [] })
  middleware = createWorkspaceMiddleware({ exit: shutdown })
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
  process.on('message', message => {
    if (message?.type === 'shutdown') void shutdown()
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
