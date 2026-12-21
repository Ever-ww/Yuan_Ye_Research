import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, linkSync, mkdtempDisposableSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { createWorkspaceMiddleware } from '../../backend/src/workspace.mjs'
import { createOrcaService } from '../../backend/src/orca/service.mjs'
import { createReadService } from '../../backend/src/read-proxy.mjs'
import { diagnose, flushLogs, traceHeaders, traceRpc } from '../../backend/src/yy/diagnostics.mjs'

function setup(t, level = 'debug') {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'YY 诊断-'))
  const original = { ...process.env }
  const env = { YY_LOG_DIR: join(tmp.path, 'Logs'), YY_LOG_LEVEL: level,
    YY_READ_DATA: join(tmp.path, 'library'), YY_READ_PORT: '0', YY_READ_ORCA_DISABLED: '1' }
  Object.assign(process.env, env)
  const cleanup = []
  t.after(async () => {
    for (const close of cleanup) await close()
    await flushLogs()
    for (const key of Object.keys(env)) {
      if (original[key] === undefined) delete process.env[key]
      else process.env[key] = original[key]
    }
    tmp.remove()
  })
  return { dir: env.YY_LOG_DIR, listen: services => listenOnLoopback(cleanup, services) }
}

async function listenOnLoopback(cleanup, services) {
  const workspace = createWorkspaceMiddleware({ services })
  const server = createServer((req, res) => workspace(req, res, () => res.writeHead(404).end()))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await workspace.shutdown()
  })
  return 'http://127.0.0.1:' + server.address().port
}

async function rows(dir) {
  await flushLogs()
  return readdirSync(dir).filter(name => name.endsWith('.jsonl')).flatMap(name =>
    readFileSync(join(dir, name), 'utf8').trim().split('\n').map(JSON.parse))
}

test('YY 请求编号在并发、异步回调及异常响应中保持隔离，错误与路由不泄漏原文', async t => {
  const { dir, listen } = setup(t)
  const secret = 'private-material-DoNotLog'
  const origin = await listen([async (req, res) => {
    await delay(req.method === 'GET' ? 20 : 5)
    diagnose('write', 'test.metric', { token: secret, headers: req.headers, count: 1, action: secret, body: secret })
    if (req.method === 'POST') throw new Error('Authorization: Bearer ' + secret)
    res.end(traceHeaders()['x-yy-request-id'])
  }])
  const spoof = 'f'.repeat(32)
  const results = await Promise.all(['GET','POST'].map(method => fetch(origin + '/api/write/projects/' + secret +
    '/file?path=' + secret, { method, headers: { 'x-yy-request-id': spoof, authorization: secret } })))
  const ids = results.map(r => r.headers.get('x-yy-request-id'))
  assert.notEqual(ids[0], ids[1])
  assert.equal(await results[0].text(), ids[0])
  assert.equal(results[1].status, 500)
  assert.equal(await results[1].text(), '')
  const records = await rows(dir)
  assert.doesNotMatch(JSON.stringify(records), /private-material|Authorization|Bearer|ffffffffffffffffffffffffffffffff/)
  for (const id of ids) {
    assert.match(id, /^[0-9a-f]{32}$/)
    const events = records.filter(r => r.requestId === id)
    assert.equal(events.filter(r => r.event === 'test.metric').length, 1)
    assert.equal(events.filter(r => r.event === 'http.done').length, 1)
    assert.equal(events.at(-1).route, '/api/write/projects/:id/file')
  }
  assert.ok(records.some(r => r.event === 'http.exception' && r.errorType === 'Error' && r.level === 'error'))
})

test('配对失败保留分类与状态，配对内容、设备信息与异常文本不写盘', async t => {
  const { dir, listen } = setup(t, 'info')
  const origin = await listen([createOrcaService({ probe: async () => true, pair: async () => {
    throw Object.assign(Error('orca://pair?code=deviceToken_private'), { code: 'pair-failed' })
  } })])
  const response = await fetch(origin + '/api/orca/pair', { method: 'POST',
    headers: { origin, 'x-yy-action': '1' } })
  assert.equal(response.status, 503)
  await response.text()
  const records = await rows(dir)
  assert.doesNotMatch(JSON.stringify(records), /orca:\/\/|deviceToken|private/)
  assert.ok(records.some(r => r.reason === 'pair-failed' && r.requestId === response.headers.get('x-yy-request-id')))
  assert.ok(records.some(r => r.event === 'http.done' && r.status === 503))
  assert.ok(records.every(r => r.level !== 'debug'))
})

test('小记与小技的 RPC 仅记受控操作及耗时，不改变返回和异常', async t => {
  const { dir } = setup(t)
  const privateResult = { text: 'private-output' }
  const problem = Object.assign(new Error('private-exception'), { code: 'ECONNRESET' })
  const call = traceRpc('note', async (method, input) => {
    assert.equal(input, 'private-input')
    if (method !== 'bots.list') throw problem
    return privateResult
  })
  assert.equal(await call('bots.list', 'private-input'), privateResult)
  await assert.rejects(call('private-method', 'private-input'), error => error === problem)
  const records = await rows(dir)
  assert.equal(records[0].rpc, 'bots.list')
  assert.equal(records[1].reason, 'ECONNRESET')
  assert.doesNotMatch(JSON.stringify(records), /private-/)
})

test('Read 网关与真实 Python 服务按同一个请求编号还原请求、工作进程与耗时', {
  skip: !existsSync(join('.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')) && '请先运行 setup:read',
}, async t => {
  const { dir, listen } = setup(t)
  const origin = await listen([createReadService()])
  const response = await fetch(origin + '/api/read/items?q=PrivatePaper', { headers: { 'x-yy-request-id': 'b'.repeat(32) } })
  assert.deepEqual(await response.json(), [])
  const id = response.headers.get('x-yy-request-id')
  assert.match(id, /^[0-9a-f]{32}$/)
  assert.notEqual(id, 'b'.repeat(32))
  const records = await rows(dir)
  const finished = records.filter(r => r.requestId === id && r.event === 'http.done')
  assert.equal(new Set(finished.map(r => r.pid)).size, 2)
  assert.ok(finished.every(r => r.durationMs >= 0 && r.status === 200 && r.service === 'read'))
  // Windows venv launchers can have a different PID from the Python worker.
  const worker = records.find(r => r.event === 'worker.ready' && r.pid !== process.pid)
  assert.ok(records.some(r => r.event === 'worker.ready' && r.pid === process.pid && r.port === worker.port))
  assert.ok(finished.some(r => r.pid === worker.pid && r.bytesOut > 0))
  assert.doesNotMatch(JSON.stringify(records), /PrivatePaper|x-yy-read-token/)
})

test('日志级别、轮转、保留期限和失效目录不影响工作台或无关文件', async t => {
  const { dir, listen } = setup(t, 'off')
  diagnose('note', 'test.off', {}, 'error')
  await flushLogs()
  assert.equal(existsSync(dir), false)
  process.env.YY_LOG_LEVEL = 'warn'
  diagnose('note', 'test.info')
  diagnose('note', 'test.warn', {}, 'warn')
  const logged = await rows(dir)
  assert.deepEqual(logged.map(r => r.event), ['test.warn'])
  const file = join(dir, 'write-host-' + process.pid + '.jsonl')
  writeFileSync(file, 'x'.repeat(5 * 1024 * 1024))
  const keep = join(dir, 'other.jsonl')
  const stale = join(dir, 'write-host-999.jsonl.2')
  for (const path of [keep, stale]) {
    writeFileSync(path, 'preserve')
    utimesSync(path, 1, 1)
  }
  diagnose('write', 'test.after', {}, 'error')
  await flushLogs()
  assert.ok(existsSync(file + '.1'))
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).event, 'test.after')
  assert.equal(existsSync(stale), false)
  linkSync(keep, join(dir, 'read-host-' + process.pid + '.jsonl'))
  diagnose('read', 'test.link', {}, 'error')
  await flushLogs()
  assert.equal(readFileSync(keep, 'utf8'), 'preserve')
  process.env.YY_LOG_DIR = keep
  const origin = await listen([])
  const response = await fetch(origin + '/api/write/unknown')
  assert.equal(response.status, 404)
  await flushLogs()
  assert.equal(readFileSync(keep, 'utf8'), 'preserve')
})
