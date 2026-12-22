import { spawn } from 'node:child_process'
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

if (!existsSync(join(dist, 'index.html'))) {
  diagnose('host', 'workspace.assets.missing', {}, 'error')
  await flushLogs()
  throw new Error('YY 网页缺失，请重新解压完整的 Windows 包。')
}
const middleware = createWorkspaceMiddleware({exit:shutdown})
const serve = sirv(dist, { dev: true, etag: true, extensions: [] })
const server = createServer((request, response) => {
  if (![host + ':' + port, 'localhost:' + port].includes(request.headers.host)) {
    response.writeHead(403).end()
    return
  }
  middleware(request, response, () => {
    if (request.url === '/') request.url = '/index.html'
    serve(request, response)
  })
})
let exiting = false
async function shutdown() {
  if (exiting) return
  exiting = true
  const closed = new Promise(resolve => server.close(resolve))
  server.closeAllConnections()
  let code = 0
  try {
    await middleware.shutdown()
    console.log('YY 已退出。')
  } catch (error) {
    code = 1
    console.error(error.message)
  }
  await closed
  await flushLogs()
  // An independent install wizard or download may still have pipes open.
  process.exit(code)
}

server.once('error', async error => {
  if (error.code === 'EADDRINUSE' && await isWorkspaceRunning()) {
    diagnose('host', 'workspace.reused', { port })
    openWorkspace()
    return
  }
  diagnose('host', 'workspace.listen.error', { error, port }, 'error')
  console.error(error.code === 'EADDRINUSE' ? '端口 ' + port + ' 已被其他程序占用。' : error.message)
  process.exitCode = 1
})
server.listen(port, host, () => {
  diagnose('host', 'workspace.listening', { port })
  void observeInstallations()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(signal, shutdown)
  openWorkspace()
  console.log('关闭此窗口或按 Ctrl+C 可退出 YY，同时停止本次启动的后台。')
  console.log('关闭网页不会停止服务。退出前请保存工作并等待任务完成。')
})
