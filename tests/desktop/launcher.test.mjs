import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { startWorkspace } from '../../desktop/workspace.cjs'

const host = '127.0.0.1'
const timeout = 12000

// Exercise the real launcher, private control channel and static file server without user data.
async function fixture(t, { assets = true, handler } = {}) {
  const temp = realpathSync(tmpdir())
  const stage = mkdtempDisposableSync(join(temp, 'YY desktop-'))
  assert.equal(dirname(realpathSync(stage.path)), temp)
  const file = name => join(stage.path, name)
  const children = []
  const probe = createServer(handler)
  t.after(async () => {
    for (const { child, exited } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await exited
    }
    if (probe.listening) {
      probe.closeAllConnections()
      await new Promise(resolve => probe.close(resolve))
    }
    stage.remove()
  })
  for (const entry of ['scripts/launch-yy.mjs', 'backend/src/yy/workspace-control.cjs',
    'node_modules/sirv', 'node_modules/totalist',
    'node_modules/@polka/url', 'node_modules/mrmime']) {
    cpSync(new URL('../../' + entry, import.meta.url), file(entry), { recursive: true })
  }
  mkdirSync(file('dist'))
  if (assets) writeFileSync(file('dist/index.html'), 'fixture')
  mkdirSync(file('backend/src/yy'), { recursive: true })
  writeFileSync(file('backend/src/yy/installation.mjs'), 'export function observeInstallations() {}')
  writeFileSync(file('backend/src/yy/diagnostics.mjs'), 'export function diagnose() {}\nexport function flushLogs() {}')
  writeFileSync(file('events'), '')
  writeFileSync(file('backend/src/workspace.mjs'), `
    import { once } from 'node:events'
    import { appendFileSync } from 'node:fs'
    import { setTimeout } from 'node:timers/promises'
    if (process.env.TEST_LOADING) {
      process.send('loading')
      await once(process, 'disconnect')
    }
    export function createWorkspaceMiddleware() {
      appendFileSync('events', 'start ')
      function middleware(req, res, next) {
        if (req.url === '/api/yy/health') res.end('{"app":"yy-research","version":1}')
        else next()
      }
      middleware.closeStatus = async () => {
        if (process.env.TEST_BUSY === 'FAIL') throw Error('check failed')
        return process.env.TEST_BUSY || 'OK'
      }
      middleware.shutdown = async () => {
        await setTimeout(20)
        appendFileSync('events', 'stop ')
        if (process.env.TEST_STOP_FAILED) throw new Error('stop failed')
      }
      if (process.env.YY_DESKTOP_CHILD !== '1') process.on('message', message => {
        if (message.type === 'ctrl-c') process.emit('SIGINT')
        else process.send('web')
      })
      return middleware
    }
  `)

  probe.listen(0, host)
  await once(probe, 'listening')
  const port = probe.address().port
  if (!handler) await new Promise(resolve => probe.close(resolve))
  const local = { LOCALAPPDATA: stage.path, YY_PORT: String(port) }
  function launch(env = {}) {
    const child = fork(file('scripts/launch-yy.mjs'), [], {
      cwd: stage.path, silent: true, windowsHide: true, execArgv: [],
      env: { ...process.env, ...local, YY_NO_OPEN: '1', YY_DESKTOP_CHILD: '1', ...env },
    })
    const messages = []
    child.on('message', value => messages.push(value))
    const exited = once(child, 'exit')
    const first = Promise.race([once(child, 'message'), exited]).then(([value]) => value)
    children.push({ child, exited })
    return { child, exited, messages, first }
  }
  async function launchWeb(env = {}) {
    const web = launch({ ...env, YY_DESKTOP_CHILD: '0' })
    await once(web.child.stdout, 'data')
    return web
  }
  async function reuseWeb() {
    // The desktop parent must resolve the private endpoint in the same isolated profile.
    for (const [name, value] of Object.entries(local)) {
      const previous = process.env[name]
      t.after(() => {
        if (previous === undefined) delete process.env[name]
        else process.env[name] = previous
      })
      process.env[name] = value
    }
    const desktop = startWorkspace(stage.path, process.execPath)
    const owned = await desktop.ready
    if (owned) await desktop.stop()
    assert.equal(owned, false)
    return desktop
  }
  return { launch, launchWeb, reuseWeb, url: 'http://' + host + ':' + port,
    events: () => readFileSync(file('events'), 'utf8') }
}

test('探测子进程返回对应实例后自行退出，不关闭已运行的 YY', { timeout }, async t => {
  const { launch, url, events } = await fixture(t)
  const owner = launch()
  assert.deepEqual(await owner.first, { type: 'ready', owned: true })
  assert.equal(await (await fetch(url)).text(), 'fixture')
  assert.equal((await fetch(url + '/api/yy/shutdown', { method: 'POST' })).status, 404)
  const instance = (await fetch(url + '/api/yy/health')).headers.get('x-yy-instance')
  assert.ok(instance)
  const reuse = launch()
  assert.deepEqual(await reuse.first, { type: 'ready', owned: false, instance })
  assert.deepEqual(await reuse.exited, [0, null])
  assert.equal(events(), 'start ')
  assert.equal(await (await fetch(url)).text(), 'fixture')
  owner.child.send({ type: 'shutdown' })
  assert.deepEqual(await owner.exited, [0, null])
  assert.equal(events(), 'start stop ')
  assert.equal(owner.messages.length, 1)
  await assert.rejects(fetch(url))
})

test('Web 先启动，桌面复用后通过私有通道正常退出并等待后台清理', { timeout }, async t => {
  const { launchWeb, reuseWeb, url, events } = await fixture(t)
  const web = await launchWeb()
  const desktop = await reuseWeb()
  assert.equal(await desktop.closeStatus(), 'OK')
  assert.equal(events(), 'start ')
  assert.equal((await fetch(url)).status, 200)
  assert.deepEqual(await Promise.all([desktop.stop(), desktop.stop()]), [0, 0])
  assert.deepEqual(await web.exited, [0, null])
  assert.equal(events(), 'start stop ')
  await assert.rejects(fetch(url))
})

test('复用后台有实时连接时返回提醒，清理失败不能报告成功', { timeout }, async t => {
  const { launchWeb, reuseWeb, events } = await fixture(t)
  const web = await launchWeb({ TEST_BUSY: 'LIVE', TEST_STOP_FAILED: '1' })
  const desktop = await reuseWeb()
  assert.equal(await desktop.closeStatus(), 'LIVE')
  assert.equal(events(), 'start ')
  assert.equal(await desktop.stop(), 1)
  assert.deepEqual(await web.exited, [1, null])
  assert.equal(events(), 'start stop ')
})

test('只有同一用户目录下的桌面端能控制已启动的工作台', { timeout }, async t => {
  const { launchWeb, launch, url, events } = await fixture(t)
  const web = await launchWeb()
  using other = mkdtempDisposableSync(join(tmpdir(), 'yy-other-'))
  const probe = launch({ LOCALAPPDATA: other.path })
  assert.deepEqual(await probe.first, { type: 'error', code: 'EADDRINUSE' })
  assert.deepEqual(await probe.exited, [1, null])
  assert.equal((await fetch(url)).status, 200)
  assert.equal(events(), 'start ')
  web.child.send({ type: 'ctrl-c' })
  assert.deepEqual(await web.exited, [0, null])
})

test('复用后原 Web 已退出，同一端口上的新 YY 不能被旧桌面关闭', { timeout }, async t => {
  const { launchWeb, reuseWeb, url, events } = await fixture(t)
  const original = await launchWeb({ TEST_BUSY: 'BUSY' })
  const desktop = await reuseWeb()
  assert.equal(await desktop.closeStatus(), 'BUSY')
  assert.equal(events(), 'start ')
  original.child.send({ type: 'ctrl-c' })
  assert.deepEqual(await original.exited, [0, null])
  const replacement = await launchWeb()
  assert.equal(await desktop.closeStatus(), 'ERROR')
  assert.notEqual(await desktop.stop(), 0)
  assert.equal(events(), 'start stop start ')
  assert.equal(await (await fetch(url)).text(), 'fixture')
  replacement.child.send({ type: 'ctrl-c' })
  assert.deepEqual(await replacement.exited, [0, null])
  assert.equal(events(), 'start stop start stop ')
})

for (const [state, expected] of [['BUSY', 'BUSY'], ['LIVE', 'LIVE'], ['FAIL', 'ERROR'], ['', 'OK']]) {
  test('桌面退出前检查 ' + expected + ' 不会停止服务', { timeout }, async t => {
    const { launch, url, events } = await fixture(t)
    const { child, first, exited } = launch({ TEST_BUSY: state })
    assert.equal((await first).owned, true)
    const response = once(child, 'message')
    child.send({ type: 'check-close', id: 7 })
    assert.deepEqual((await response)[0], { type: 'close-status', id: 7, status: expected })
    assert.equal(events(), 'start ')
    assert.equal((await fetch(url)).status, 200)
    child.send({ type: 'shutdown' })
    assert.deepEqual(await exited, [0, null])
  })
}

test('桌面端意外断开后等待后台清理完成', { timeout }, async t => {
  const { launch, events } = await fixture(t)
  const { child, exited, first } = launch()
  assert.deepEqual(await first, { type: 'ready', owned: true })
  child.disconnect()
  assert.deepEqual(await exited, [0, null])
  assert.equal(events(), 'start stop ')
})

test('桌面端在模块加载期间离开，子进程不会独自启动后台', { timeout }, async t => {
  const { launch, events } = await fixture(t)
  const { child, exited, first } = launch({ TEST_LOADING: '1' })
  assert.equal(await first, 'loading')
  child.disconnect()
  assert.deepEqual(await exited, [0, null])
  assert.equal(events(), '')
})

test('关闭请求和断开只清理一次，清理失败保留非零退出码', { timeout }, async t => {
  const { launch, events } = await fixture(t)
  const { child, exited, first } = launch({ TEST_STOP_FAILED: '1' })
  assert.deepEqual(await first, { type: 'ready', owned: true })
  child.send({ type: 'shutdown' })
  child.disconnect()
  assert.deepEqual(await exited, [1, null])
  assert.equal(events(), 'start stop ')
})

for (const action of ['shutdown', 'disconnect']) {
  test('检查端口期间桌面端退出 ' + action + '，不启动或接管服务', { timeout }, async t => {
    const { promise, resolve } = Promise.withResolvers()
    const { launch, events } = await fixture(t, { handler: () => resolve() })
    const { child, exited, messages } = launch()
    await promise
    if (action === 'shutdown') child.send({ type: 'shutdown' })
    else child.disconnect()
    assert.deepEqual(await exited, [0, null])
    assert.deepEqual(messages, [])
    assert.equal(events(), '')
  })
}

for (const [code, options, env] of [
  ['EADDRINUSE', { handler: (_req, res) => res.end('{"app":"other","version":1}') }],
  ['ASSETS_MISSING', { assets: false }],
  ['START_FAILED', {}, { YY_PORT: '-1' }],
]) {
  test('桌面启动失败返回 ' + code + ' 并结束进程', { timeout }, async t => {
    const { launch, events } = await fixture(t, options)
    const { messages, exited } = launch(env)
    assert.deepEqual(await exited, [1, null])
    assert.deepEqual(messages, [{ type: 'error', code }])
    assert.equal(events(), '')
  })
}

test('仅返回 YY 健康 JSON 的服务缺少实例标识，桌面拒绝复用', { timeout }, async t => {
  const { launch, events } = await fixture(t, {
    handler: (_req, res) => res.end('{"app":"yy-research","version":1}'),
  })
  const { messages, exited } = launch()
  assert.deepEqual(await exited, [1, null])
  assert.deepEqual(messages, [{ type: 'error', code: 'EADDRINUSE' }])
  assert.equal(events(), '')
})

test('普通网页启动忽略桌面关闭消息，仍响应 Ctrl+C', { timeout }, async t => {
  const { launchWeb, url, events } = await fixture(t)
  const { child, first, exited } = await launchWeb()
  child.send({ type: 'shutdown' })
  assert.equal(await first, 'web')
  assert.equal(await (await fetch(url)).text(), 'fixture')
  child.send({ type: 'ctrl-c' })
  assert.deepEqual(await exited, [0, null])
  assert.equal(events(), 'start stop ')
})
