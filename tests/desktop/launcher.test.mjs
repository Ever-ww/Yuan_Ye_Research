import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const host = '127.0.0.1'
const timeout = 12000

// Only the launcher and static file server are real. No plugin imports or user data.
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
  for (const entry of ['scripts/launch-yy.mjs', 'node_modules/sirv', 'node_modules/totalist',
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
  function launch(env = {}) {
    const child = fork(file('scripts/launch-yy.mjs'), [], {
      cwd: stage.path, silent: true, windowsHide: true, execArgv: [],
      env: { ...process.env, LOCALAPPDATA: stage.path, YY_NO_OPEN: '1', YY_DESKTOP_CHILD: '1', YY_PORT: String(port), ...env },
    })
    const messages = []
    child.on('message', value => messages.push(value))
    const exited = once(child, 'exit')
    const first = Promise.race([once(child, 'message'), exited]).then(([value]) => value)
    children.push({ child, exited })
    return { child, exited, messages, first }
  }
  return { launch, url: 'http://' + host + ':' + port, events: () => readFileSync(file('events'), 'utf8') }
}

test('桌面端复用已有 YY，只有监听进程通过私有通道关闭服务', { timeout }, async t => {
  const { launch, url, events } = await fixture(t)
  const owner = launch()
  assert.deepEqual(await owner.first, { type: 'ready', owned: true })
  assert.equal(await (await fetch(url)).text(), 'fixture')
  assert.equal((await fetch(url + '/api/yy/shutdown', { method: 'POST' })).status, 404)
  const reuse = launch()
  assert.deepEqual(await reuse.first, { type: 'ready', owned: false })
  assert.deepEqual(await reuse.exited, [0, null])
  assert.equal(events(), 'start ')
  assert.equal(await (await fetch(url)).text(), 'fixture')
  owner.child.send({ type: 'shutdown' })
  assert.deepEqual(await owner.exited, [0, null])
  assert.equal(events(), 'start stop ')
  assert.equal(owner.messages.length, 1)
  await assert.rejects(fetch(url))
})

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

test('普通网页启动忽略桌面关闭消息，仍响应 Ctrl+C', { timeout }, async t => {
  const { launch, url, events } = await fixture(t)
  const { child, first, exited } = launch({ YY_DESKTOP_CHILD: '0' })
  await once(child.stdout, 'data')
  child.send({ type: 'shutdown' })
  assert.equal(await first, 'web')
  assert.equal(await (await fetch(url)).text(), 'fixture')
  child.send({ type: 'ctrl-c' })
  assert.deepEqual(await exited, [0, null])
  assert.equal(events(), 'start stop ')
})
