import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createPythonService } from '../../backend/src/python-proxy.mjs'
import { createWorkspaceMiddleware } from '../../backend/src/workspace.mjs'

const route = '/api/yy/uninstall'

async function listen(t, handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  return server.address().port
}

async function fixture(t, { services = [], portable = false, platform = 'win32', exit = true } = {}) {
  // Only placeholder files are visible to detection. The launch function
  // never starts PowerShell, YY, a browser, or any external process.
  const temp = await mkdtempDisposable(join(tmpdir(), 'yy-uninstall-host-'))
  const root = join(temp.path, portable ? 'app' : 'source')
  await mkdir(root)
  const old = { YY_LOG_LEVEL: process.env.YY_LOG_LEVEL, SystemRoot: process.env.SystemRoot }
  process.env.YY_LOG_LEVEL = 'off'
  process.env.SystemRoot ??= root
  const children = new EventEmitter()
  const calls = []
  const closed = []
  t.after(async () => {
    for (const { child } of calls) {
      child.emit('close')
      child.stdin.destroy()
      child.stdout.destroy()
    }
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await temp.remove()
  })
  await mkdir(join(root, 'scripts'))
  const loader = join(root, 'scripts', 'uninstall.ps1')
  await writeFile(loader, '')
  if (portable) {
    await writeFile(join(temp.path,'Uninstall.exe'),'')
    await mkdir(join(root, 'runtime'))
    await writeFile(join(root, 'runtime', 'node.exe'), '')
  } else {
    await mkdir(join(root,'scripts','uninstall'))
    await writeFile(join(root,'scripts','uninstall','Wizard.cs'),'')
  }
  function launch(file, args, options) {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() })
    const replies = []
    child.stdin.setEncoding('utf8').on('data', line => replies.push(line.trim()))
    calls.push({ child, file, args, pipes: options.stdio, replies })
    children.emit('start', child)
    return child
  }
  const app = createWorkspaceMiddleware({
    services, exit: exit ? () => closed.push(calls.at(-1).replies.at(-1)) : undefined,
    wizard: { root, platform, launch },
  })
  const port = await listen(t, (req, res) => app(req, res, () => res.writeHead(404).end()))
  const origin = 'http://127.0.0.1:' + port
  const headers = { origin, 'x-yy-action': '1', 'sec-fetch-site': 'same-origin' }
  function send(method = 'POST', path = route, fields = headers, body) {
    return new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port, path, method, headers: fields, agent: false }, res => {
        let text = ''
        res.setEncoding('utf8').on('data', chunk => { text += chunk })
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
        res.on('error', reject)
      }).on('error', reject).end(body)
    })
  }
  async function start() {
    const started = once(children, 'start')
    const pending = send()
    const [child] = await started
    return { child, pending }
  }
  return { send, headers, start, calls, closed, loader }
}

async function command(child, line) {
  const reply = once(child.stdin, 'data')
  child.stdout.write(line + '\r\n')
  const [data] = await reply
  await setImmediate()
  return data.trim()
}

function startRead(send, headers) {
  const body = '{"action":"start"}'
  return send('POST', '/api/yy/services/read',
    { ...headers, 'content-type': 'application/json', 'content-length': body.length }, body)
}

test('卸载入口仅接受本机同源空 POST，浏览器无法直接发送清理指令', { timeout: 10000 }, async t => {
  const { send, headers, calls, closed } = await fixture(t)
  const status = await send('GET', route, {})
  assert.equal(status.status, 200)
  assert.deepEqual(JSON.parse(status.text), { supported: true, portable: false })
  assert.equal(status.headers['cache-control'], 'no-store')
  for (const fields of [
    { origin: headers.origin }, { 'x-yy-action': '1' },
    { ...headers, origin: 'http://localhost:9999' },
    { ...headers, 'sec-fetch-site': 'cross-site' },
    { ...headers, 'x-yy-action': 'STOP' },
    { ...headers, host: 'example.invalid:5173', origin: 'http://example.invalid:5173' },
  ]) assert.equal((await send('POST', route, fields)).status, 403)
  assert.equal((await send('GET', route, { origin: 'https://example.invalid' })).status, 403)
  assert.equal((await send('DELETE')).status, 405)
  assert.equal((await send('POST', route + '?action=STOP')).status, 400)
  assert.equal((await send('POST', route + '/stop')).status, 404)
  assert.equal((await send('POST', route, { ...headers, 'transfer-encoding': 'chunked' })).status, 400)
  for (const body of ['STOP', '{"action":"stop"}', '{"path":"example"}']) {
    assert.equal((await send('POST', route, { ...headers, 'content-length': Buffer.byteLength(body) }, body)).status, 400)
  }
  assert.deepEqual(calls, [])
  assert.deepEqual(closed, [])
})

test('非 Windows 和无法安全退出的宿主都不启动本机向导', async t => {
  for (const options of [{ platform: 'linux' }, { exit: false }]) {
    await t.test(JSON.stringify(options), async t => {
      const { send, calls } = await fixture(t, options)
      assert.equal(JSON.parse((await send('GET')).text).supported, false)
      assert.equal((await send()).status, 503)
      assert.deepEqual(calls, [])
    })
  }
})

test('等待向导 OPEN 才确认，启动和运行期间拒绝重复打开，关闭后可重试', { timeout: 10000 }, async t => {
  const { send, start, calls, closed, loader } = await fixture(t, { portable: true })
  assert.deepEqual(JSON.parse((await send('GET')).text), { supported: true, portable: true })
  const first = await start()
  first.child.stdout.write('STOP\r\n')
  assert.equal((await send()).status, 409)
  assert.deepEqual(calls[0].replies, [])
  first.child.emit('close')
  const failed = await first.pending
  assert.equal(failed.status, 503)
  assert.match(JSON.parse(failed.text).error, /Uninstall\.exe/)
  const { child, pending } = await start()
  child.stdout.write('OPEN\r\n')
  const response = await pending
  assert.equal(response.status, 202)
  assert.deepEqual(JSON.parse(response.text), { opened: true })
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.match(calls[1].file, /powershell\.exe$/i)
  assert.deepEqual(calls[1].args.slice(-2), ['-File', loader])
  assert.deepEqual(calls[1].pipes.slice(0, 2), ['pipe', 'pipe'])
  assert.equal((await send()).status, 409)
  assert.equal((await send('POST', route + '?STOP')).status, 400)
  first.child.stdout.write('OPEN\nSTOP\n')
  child.stdout.write('UNKNOWN\nSTOP extra\n')
  assert.equal(await command(child, 'CHECK'), 'OK')
  assert.deepEqual(calls[1].replies, ['OK'])
  assert.equal(calls.length, 2)
  assert.deepEqual(closed, [])
})

test('本机管道在 STOP 时重新检查后台，忙碌、连接和检测异常均不退出，空闲才关闭一次', { timeout: 12000 }, async t => {
  const requests = []
  let status = { busy: false, live: false }
  const port = await listen(t, (req, res) => {
    requests.push([req.method, req.url])
    res.end(JSON.stringify(status))
  })
  const launched = Promise.withResolvers(), ready = Promise.withResolvers(), closedWorker = Promise.withResolvers()
  const stopping = Promise.withResolvers(), release = Promise.withResolvers()
  let stoppingCount = 0, localBusy = false
  const service = createPythonService('read', () => 1024, () => {
    launched.resolve()
    return { ready: ready.promise, closed: closedWorker.promise, async stop() {
      stoppingCount++
      stopping.resolve()
      await release.promise
      closedWorker.resolve()
      return 0
    } }
  }, { busy: () => localBusy })
  const { send, headers, start, closed, calls } = await fixture(t, { services: [service] })
  const { child, pending } = await start()
  child.stdout.write('OPEN\n')
  assert.equal((await pending).status, 202)
  assert.equal(await command(child, 'CHECK'), 'OK')
  assert.equal(requests.length, 0)
  const startup = startRead(send, headers)
  await launched.promise
  assert.equal(await command(child, 'STOP'), 'BUSY')
  ready.resolve({ port, token: 'fixture', name: 'read' })
  assert.equal((await startup).status, 200)
  assert.equal(await command(child, 'CHECK'), 'OK')
  status = { busy: false, live: true }
  assert.equal(await command(child, 'STOP'), 'LIVE')
  localBusy = true
  assert.equal(await command(child, 'CHECK'), 'BUSY')
  localBusy = false
  status = { busy: true, live: false }
  assert.equal(await command(child, 'STOP'), 'BUSY')
  status = {}
  assert.equal(await command(child, 'STOP'), 'BUSY')
  assert.equal((await send('GET', '/api/yy/health')).status, 200)
  assert.equal(stoppingCount, 0)
  assert.deepEqual(closed, [])

  status = { busy: false, live: false }
  const finish = command(child, 'STOP')
  await stopping.promise
  child.stdout.write('STOP\n')
  assert.equal((await send('GET', '/api/yy/health')).status, 503)
  assert.deepEqual(closed, [])
  release.resolve()
  assert.equal(await finish, 'OK')
  assert.equal(stoppingCount, 1)
  assert.deepEqual(closed, ['OK'])
  assert.deepEqual(calls[0].replies, ['OK', 'BUSY', 'OK', 'LIVE', 'BUSY', 'BUSY', 'BUSY', 'OK'])
  assert.ok(requests.length >= 6 && requests.every(([method, path]) => method === 'GET' && path === '/_yy/service'))
})

test('检测或关闭失败向本机向导返回 ERROR，禁止继续卸载', { timeout: 10000 }, async t => {
  let state = 'throw', stops = 0
  const service = {
    uninstallStatus() { if (state === 'throw') throw new Error('fixture'); return state },
    shutdown() { stops++; throw new Error('fixture') },
  }
  const { start, closed } = await fixture(t, { services: [service] })
  const { child, pending } = await start()
  child.stdout.write('OPEN\n')
  assert.equal((await pending).status, 202)
  for (state of ['throw', 'ERROR', 'unknown', undefined]) {
    assert.equal(await command(child, 'CHECK'), 'ERROR')
    assert.equal(await command(child, 'STOP'), 'ERROR')
  }
  assert.equal(stops, 0)
  state = 'OK'
  assert.equal(await command(child, 'STOP'), 'ERROR')
  assert.equal(stops, 1)
  assert.deepEqual(closed, [])
})

test('Python 进程非零退出禁止继续卸载', { timeout: 10000 }, async t => {
  const port = await listen(t, (_, res) => res.end('{"live":false,"busy":false}'))
  const worker = Promise.withResolvers()
  const service = createPythonService('read', () => 1024, () => ({
    ready: Promise.resolve({ port, token: 'fixture', name: 'read' }),
    closed: worker.promise,
    async stop() { worker.resolve(1); return 1 },
  }))
  const { send, headers, start, closed } = await fixture(t, { services: [service] })
  assert.equal((await startRead(send, headers)).status, 200)
  const { child, pending } = await start()
  child.stdout.write('OPEN\n')
  assert.equal((await pending).status, 202)
  assert.equal(await command(child, 'CHECK'), 'OK')
  assert.equal(await command(child, 'STOP'), 'ERROR')
  assert.equal(await worker.promise, 1)
  assert.deepEqual(closed, [])
})
