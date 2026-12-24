import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createOrcaService } from '../../backend/src/orca/service.mjs'

const host = '127.0.0.1:5173'
const headers = { host, origin: 'http://' + host, 'x-yy-action': '1' }
const instanceId = '7213-638921997000000000'
const instanceHeaders = { ...headers, 'x-yy-instance': instanceId }

// Exercise the middleware without opening a port, checking the real PC or running installers.
function fixture({ state = {}, probe, detect, identify, commands = {}, desktopInfo, inspectAgents, openDesktop,
  closeDesktop = async () => { throw new Error('Unexpected desktop close') }, pair } = {}) {
  const local = { installed: false, running: false, downloaded: false, supported: true, ...state }
  const calls = []
  const cleanups = []
  const service = createOrcaService({
    desktopInfo, inspectAgents, openDesktop, closeDesktop, pair,
    probe: probe ?? (async () => false),
    detect: detect ?? (async () => ({ ...local })),
    identify: identify ?? (async () => null),
    stopOwned: async id => {
      cleanups.push(id)
      return commands.stopOwned?.(local, id)
    },
    commands: Object.fromEntries(['start', 'stop', 'download', 'install'].map(action => [action, async (...args) => {
      calls.push(action)
      return commands[action]?.(local, ...args)
    }])),
  })

  async function request(action, method = 'POST', requestHeaders = headers) {
    const result = { headers: {} }
    await service({ url: '/api/orca/' + action, method, headers: requestHeaders }, {
      setHeader(name, value) { result.headers[name] = value },
      writeHead(status, values) {
        result.status = status
        Object.assign(result.headers, values)
        return this
      },
      end(body) { result.body = JSON.parse(body) },
    }, () => assert.fail('Unmatched Orca route: ' + action))
    // POST acknowledges before the operation settles. Flush the injected async callbacks.
    await setImmediate()
    assert.equal(result.headers['Cache-Control'], 'no-store')
    return result
  }

  async function status(manage = false) {
    const result = await request(manage ? 'status?manage=1' : 'status', 'GET')
    assert.equal(result.status, 200)
    return result.body
  }
  return { request, status, calls, cleanups, shutdown: service.shutdown, uninstallStatus: service.uninstallStatus }
}

test('普通桌面配对先请求确认，状态接口不公开确认或进程号，旧切换操作不可用', async () => {
  let opens = 0
  const { request, calls, cleanups, shutdown, status } = fixture({
    probe: async () => true,
    openDesktop: async (...args) => { assert.deepEqual(args, []); opens++ },
    pair: async () => {
      throw Object.assign(new Error('private details'), { code: 'desktop-running', instanceId })
    },
  })
  assert.equal((await request('switch', 'POST', instanceHeaders)).status, 404)
  const offer = await request('pair')
  assert.equal(offer.status, 409)
  assert.equal(offer.body.code, 'desktop-running')
  assert.deepEqual(Object.keys(offer.body).sort(), ['code', 'confirmId', 'error'])
  assert.match(offer.body.confirmId, /^[\da-f-]{36}$/)
  assert.match(offer.body.error, /确认.*切换/)
  assert.doesNotMatch(offer.body.error, /private|7213-/)
  assert.doesNotMatch(JSON.stringify(await status()), /confirmId|desktopInstanceId|7213-/)
  assert.equal((await request('switch', 'POST', instanceHeaders)).status, 404)
  assert.equal(opens, 0)
  assert.equal((await request('desktop')).status, 200)
  assert.equal(opens, 1)
  assert.equal((await request('switch-and-pair', 'POST',
    { ...headers, 'x-yy-confirmation': offer.body.confirmId })).status, 409)
  await shutdown()
  assert.deepEqual(calls, [])
  assert.deepEqual(cleanups, [])
})

test('已有桌面窗口但网页尚未就绪时仅激活，不再启动服务或申请配对', async () => {
  const events = []
  const { request, calls, cleanups, shutdown } = fixture({
    state: { installed: true, running: true },
    openDesktop: async (...args) => { events.push(['activate', ...args]) },
    pair: async () => { events.push(['pair']) },
  })
  assert.equal((await request('desktop')).status, 200)
  assert.deepEqual(events, [['activate']])
  await shutdown()
  assert.deepEqual(calls, [])
  assert.deepEqual(cleanups, [])
})

test('首次打开桌面先等后台网页和实例核验，再请求同一实例显示窗口', async () => {
  const events = []
  const ready = Promise.withResolvers()
  let launched = false
  const { request, calls, cleanups, shutdown, uninstallStatus } = fixture({
    state: { installed: true },
    commands: { start() { launched = true; return instanceId } },
    probe: () => launched ? ready.promise : false,
    identify: async () => { events.push(['verify']); return instanceId },
    openDesktop: async (...args) => { events.push(['activate', ...args]) },
    pair: async () => { events.push(['pair']) },
  })
  const opening = request('desktop')
  await setImmediate()
  assert.deepEqual(calls, ['start'])
  assert.equal(uninstallStatus(), 'BUSY')
  for (const action of ['start', 'desktop', 'pair', 'stop', 'restart']) {
    assert.equal((await request(action, 'POST', instanceHeaders)).status, 409)
  }
  assert.deepEqual(events, [])
  ready.resolve(true)
  assert.deepEqual((await opening).body, { ok: true })
  assert.deepEqual(events, [['verify'], ['activate', instanceId]])
  assert.equal(uninstallStatus(), 'OK')
  assert.deepEqual(calls, ['start'])
  await shutdown()
  assert.deepEqual(cleanups, [instanceId])
})

test('桌面启动被阻止、无实例或监听易主时不打开窗口，不重试', async () => {
  for (const reason of ['unsupported', 'missing', 'no-id', 'changed', 'late-change']) {
    const opens = []
    let online = false
    const { request, status, calls } = fixture({
      state: { installed: reason !== 'missing', supported: reason !== 'unsupported' },
      commands: { start() { online = true; return reason === 'no-id' ? undefined : instanceId } },
      probe: async () => online,
      identify: async () => reason === 'changed' ? '7214-638921998000000000' : instanceId,
      openDesktop: async id => {
        opens.push(id)
        throw Object.assign(new Error('private details'), { code: 'not-managed' })
      },
    })
    const result = await request('desktop')
    assert.equal(result.status, 503, reason)
    assert.doesNotMatch(result.body.error, /private|7213-/)
    assert.deepEqual(calls, ['unsupported', 'missing'].includes(reason) ? [] : ['start'], reason)
    assert.deepEqual(opens, reason === 'late-change' ? [instanceId] : [], reason)
    assert.equal((await status()).operation, null)
  }
})

test('等待网页超时保留原启动实例，不用第二次启动打开桌面', async t => {
  t.mock.timers.enable({ apis: ['Date'] })
  let started = false
  let opens = 0
  const { request, shutdown, cleanups, calls } = fixture({
    state: { installed: true },
    commands: { start() { started = true; return instanceId } },
    probe: () => { if (started) t.mock.timers.tick(31000); return false },
    openDesktop: async () => { opens++ },
  })
  const result = await request('desktop')
  assert.equal(result.status, 503)
  assert.match(result.body.error, /6768/)
  assert.deepEqual(calls, ['start'])
  assert.equal(opens, 0)
  await shutdown()
  assert.deepEqual(cleanups, [instanceId])
})

test('打开桌面期间退出 YY，等待已提交的进程操作，不再提交新的激活请求', async () => {
  for (const step of ['detect', 'start', 'identify', 'activate']) {
    let launched = false
    const gate = Promise.withResolvers()
    const events = []
    const { request, shutdown, cleanups } = fixture({
      detect: async () => {
        if (step === 'detect') await gate.promise
        return { installed: true, supported: true }
      },
      commands: { async start() {
        events.push('start')
        if (step === 'start') await gate.promise
        launched = true
        return instanceId
      } },
      probe: async () => launched,
      identify: async () => { if (step === 'identify') await gate.promise; return instanceId },
      openDesktop: async () => { events.push('activate'); await gate.promise },
    })
    const opening = request('desktop')
    await setImmediate()
    const done = shutdown()
    if (step === 'start' || step === 'activate') {
      await setImmediate()
      assert.deepEqual(cleanups, [])
    } else {
      await done
    }
    gate.resolve()
    await done
    assert.equal((await opening).status, 503, step)
    assert.deepEqual(events, step === 'detect' ? [] : step === 'activate' ? ['start', 'activate'] : ['start'], step)
    assert.deepEqual(cleanups, step === 'detect' ? [] : [instanceId], step)
  }
})

test('仅允许本机同源、带操作标记的 POST 执行 Orca 命令', async () => {
  const { request, calls } = fixture()
  for (const invalid of [
    { host: 'yy-agent.localhost:5173', origin: 'http://yy-agent.localhost:5173' },
    { origin: 'http://127.0.0.1:5174' },
    { origin: undefined },
    { 'x-yy-action': undefined },
    { 'x-yy-action': '0' },
  ]) {
    assert.equal((await request('download', 'POST', { ...headers, ...invalid })).status, 403)
  }
  assert.equal((await request('status', 'GET', { host: 'example.org:5173' })).status, 403)
  const wrongStatus = await request('status', 'POST')
  assert.equal(wrongStatus.status, 405)
  assert.equal(wrongStatus.headers.Allow, 'GET')
  for (const action of ['download', 'start', 'install', 'stop', 'restart']) {
    const result = await request(action, 'GET')
    assert.equal(result.status, 405)
    assert.equal(result.headers.Allow, 'POST')
  }
  for (const unknown of ['remove', 'constructor', '__proto__']) {
    assert.equal((await request(unknown)).status, 404)
  }
  assert.deepEqual(calls, [])
})

test('运行环境仅收到同源操作才检查，合并同时请求且下次重新读取配置', async () => {
  let reads = 0
  let opens = 0
  const gate = Promise.withResolvers()
  const { request, status } = fixture({
    probe: async () => true,
    desktopInfo: async () => ({ installed: true, version: '1.4.305' }),
    inspectAgents: async () => {
      reads++
      await gate.promise
      return { profile: 'local-default', agents: [{ id: 'codex', status: reads > 1 ? 'found' : 'missing' }] }
    },
    openDesktop: async () => { opens++ },
  })
  await status()
  await status(true)
  for (const route of ['diagnostics', 'desktop']) {
    assert.equal((await request(route, 'GET')).status, 405)
    assert.equal((await request(route, 'POST', { ...headers, origin: 'http://127.0.0.1:6768' })).status, 403)
    assert.equal((await request(route, 'POST', { host, origin: headers.origin })).status, 403)
    assert.equal((await request(route, 'POST', { ...headers, host: 'untrusted:5173' })).status, 403)
  }
  assert.equal(reads, 0)
  assert.equal(opens, 0)
  const first = request('diagnostics')
  const second = request('diagnostics')
  gate.resolve()
  const result = await first
  assert.equal(result.status, 200)
  assert.equal(result.body.desktop.version, '1.4.305')
  assert.equal(result.body.agents[0].status, 'missing')
  assert.deepEqual((await second).body, result.body)
  assert.equal(reads, 1)
  assert.equal((await request('diagnostics')).body.agents[0].status, 'found')
})

test('桌面端和后台操作互斥，打开桌面端后旧实例确认失效', async () => {
  const gate = Promise.withResolvers()
  let launches = 0
  const { request, status, calls } = fixture({
    probe: async () => true, identify: async () => instanceId,
    openDesktop: async (...args) => {
      assert.deepEqual(args, [])
      launches++
      await gate.promise
    },
  })
  assert.equal((await status(true)).canStop, true)
  const opening = request('desktop?path=fake')
  assert.equal((await request('desktop')).status, 409)
  assert.equal((await request('stop', 'POST', instanceHeaders)).status, 409)
  assert.equal((await status()).operation, 'desktop')
  assert.equal((await status(true)).canStop, false)
  gate.resolve()
  assert.equal((await opening).body.ok, true)
  assert.equal((await request('restart', 'POST', instanceHeaders)).status, 409)
  assert.equal(launches, 1)
  assert.deepEqual(calls, [])
})

test('打开桌面前发起的管理状态即使较迟返回也不能恢复停止权限', async () => {
  const gate = Promise.withResolvers()
  const { request, status, calls } = fixture({
    probe: async () => true,
    identify: () => gate.promise,
    openDesktop: async () => {},
  })
  const slow = status(true)
  await setImmediate()
  assert.equal((await request('desktop')).status, 200)
  gate.resolve(instanceId)
  assert.equal((await slow).canStop, false)
  assert.equal((await request('stop', 'POST', instanceHeaders)).status, 409)
  assert.deepEqual(calls, [])
})

test('诊断局部失败保留另一项结果，不把本机异常原文交给网页', async () => {
  const fail = async () => { throw new Error('private details') }
  const { request } = fixture({
    probe: async () => true,
    desktopInfo: fail, inspectAgents: async () => ({ profile: 'local-default', agents: [] }), openDesktop: fail,
  })
  const result = await request('diagnostics')
  assert.equal(result.body.profile, 'local-default')
  assert.equal(result.body.desktop.installed, null)
  assert.doesNotMatch(JSON.stringify(result.body), /private/)
  const open = await request('desktop')
  assert.equal(open.status, 503)
  assert.doesNotMatch(open.body.error, /private/)
  const other = fixture({ desktopInfo: async () => ({ installed: true, version: null }), inspectAgents: fail })
  assert.deepEqual((await other.request('diagnostics')).body, {
    desktop: { installed: true, version: null }, profile: 'unavailable', agents: [],
  })
})

test('普通状态不查询实例，管理状态只允许控制已就绪且可识别的后台', async () => {
  let available = false
  let id = null
  let checks = 0
  const { status, request, calls } = fixture({
    probe: async () => available,
    identify: async () => { checks++; return id },
  })
  const offline = await status(true)
  assert.equal(offline.canStop, false)
  assert.equal(offline.instanceId, undefined)
  available = true
  const normal = await status()
  assert.equal(normal.canStop, undefined)
  assert.equal(normal.instanceId, undefined)
  assert.equal(checks, 0)
  const external = await status(true)
  assert.equal(external.available, true)
  assert.equal(external.canStop, false)
  assert.equal(external.instanceId, undefined)
  for (const action of ['stop', 'restart']) {
    assert.equal((await request(action, 'POST', instanceHeaders)).status, 409)
  }
  id = instanceId
  const managed = await status(true)
  assert.equal(managed.canStop, true)
  assert.equal(managed.instanceId, instanceId)
  assert.equal((await status()).instanceId, undefined)
  assert.deepEqual(calls, [])
})

test('停止和重启拒绝未确认、跨来源、缺少标记和失效的目标', async () => {
  let id = instanceId
  const { status, request, calls } = fixture({ probe: async () => true, identify: async () => id })
  for (const action of ['stop', 'restart']) {
    assert.equal((await request(action, 'POST', instanceHeaders)).status, 409)
  }
  assert.equal((await status(true)).instanceId, instanceId)
  for (const action of ['stop', 'restart']) {
    for (const invalid of [{ origin: 'http://127.0.0.1:5174' }, { 'x-yy-action': undefined }]) {
      assert.equal((await request(action, 'POST', { ...instanceHeaders, ...invalid })).status, 403)
    }
    assert.equal((await request(action)).status, 409)
    assert.equal((await request(action, 'POST', { ...headers, 'x-yy-instance': '7213' })).status, 409)
  }
  // Simulate PID reuse: the later inspection belongs to a different process.
  id = '7213-638921997000000001'
  assert.equal((await status(true)).instanceId, id)
  for (const action of ['stop', 'restart']) {
    assert.equal((await request(action, 'POST', instanceHeaders)).status, 409)
  }
  assert.deepEqual(calls, [])
})

test('停止只处理确认的实例，合并重复请求并在停止期间禁止其他操作', async () => {
  let available = true
  let target
  const pending = Promise.withResolvers()
  const { status, request, calls } = fixture({
    state: { installed: true },
    probe: async () => available,
    identify: async () => instanceId,
    commands: { async stop(local, id) {
      target = id
      await pending.promise
      available = false
    } },
  })
  try {
    assert.equal((await status(true)).canStop, true)
    assert.equal((await request('stop', 'POST', instanceHeaders)).status, 202)
    const stopping = await status(true)
    assert.equal(stopping.operation, 'stop')
    assert.equal(stopping.canStop, false)
    assert.equal(stopping.instanceId, undefined)
    assert.equal((await request('stop', 'POST', instanceHeaders)).status, 202)
    assert.equal((await request('restart', 'POST', instanceHeaders)).status, 409)
    assert.equal((await request('start')).status, 409)
    assert.equal(target, instanceId)
    assert.deepEqual(calls, ['stop'])
  } finally {
    pending.resolve()
    await setImmediate()
  }
  const stopped = await status(true)
  assert.equal(stopped.operation, null)
  assert.equal(stopped.available, false)
  assert.equal(stopped.canStop, false)
  assert.equal(stopped.error, undefined)
  assert.equal((await request('stop', 'POST', instanceHeaders)).status, 409)
  assert.deepEqual(calls, ['stop'])
})

test('重启先等待目标退出，完成后可管理新实例', { timeout: 5000 }, async () => {
  let available = true
  let id = instanceId
  const nextId = '8124-638921997000000010'
  const pending = Promise.withResolvers()
  const ready = Promise.withResolvers()
  const { status, request, calls, cleanups, shutdown } = fixture({
    state: { installed: true },
    probe: async () => {
      if (id === nextId && available) ready.resolve()
      return available
    },
    identify: async () => id,
    commands: {
      async stop() {
        await pending.promise
        available = false
      },
      start() {
        id = nextId
        available = true
        return nextId
      },
    },
  })
  try {
    assert.equal((await status(true)).instanceId, instanceId)
    assert.equal((await request('restart', 'POST', instanceHeaders)).status, 202)
    assert.equal((await status(true)).operation, 'restart')
    assert.deepEqual(calls, ['stop'])
  } finally {
    pending.resolve()
  }
  await ready.promise
  await setImmediate()
  const restarted = await status(true)
  assert.equal(restarted.operation, null)
  assert.equal(restarted.instanceId, nextId)
  assert.equal(restarted.ownedBySession, true)
  assert.equal((await status()).ownedBySession, undefined)
  assert.equal(restarted.error, undefined)
  assert.equal((await request('restart', 'POST', instanceHeaders)).status, 409)
  assert.deepEqual(calls, ['stop', 'start'])
  id = '8124-638921997000000011'
  const replaced = await status(true)
  assert.equal(replaced.instanceId, id)
  assert.equal(replaced.ownedBySession, undefined)
  await shutdown()
  assert.deepEqual(cleanups, [nextId])
})

test('退出不接管外部或旧实例，即使管理页曾显示可停止', async () => {
  for (const id of [null, instanceId]) {
    const { request, status, calls, cleanups, shutdown } = fixture({
      probe: async () => true, identify: async () => id,
    })
    const managed = await status(true)
    assert.equal(managed.canStop, Boolean(id))
    assert.equal(managed.ownedBySession, undefined)
    await request('start')
    await shutdown()
    assert.deepEqual(calls, [])
    assert.deepEqual(cleanups, [])
  }
})

test('关闭等待已发出的启动返回，跳过就绪轮询，合并重复关闭并拒绝新操作', async () => {
  const starting = Promise.withResolvers()
  const stopping = Promise.withResolvers()
  const { request, calls, cleanups, shutdown } = fixture({
    state: { installed: true },
    commands: { start: () => starting.promise, stopOwned: () => stopping.promise },
  })
  await request('start')
  assert.deepEqual(calls, ['start'])
  const first = shutdown()
  assert.equal(first, shutdown())
  for (const action of ['start', 'stop', 'restart', 'install', 'desktop', 'diagnostics']) {
    assert.equal((await request(action, 'POST', instanceHeaders)).status, 503)
  }
  assert.deepEqual(cleanups, [])
  starting.resolve(instanceId)
  await setImmediate()
  assert.deepEqual(cleanups, [instanceId])
  assert.equal(await Promise.race([first.then(() => 'done'), setImmediate('waiting')]), 'waiting')
  stopping.resolve()
  await first
  await shutdown()
  assert.deepEqual(cleanups, [instanceId])
})

test('探测中退出不再发起启动，已打开的安装向导不阻塞关闭', async () => {
  const scan = Promise.withResolvers()
  const beforeLaunch = fixture({ detect: () => scan.promise })
  await beforeLaunch.request('start')
  await beforeLaunch.shutdown()
  scan.resolve({ installed: true, supported: true })
  await setImmediate()
  assert.deepEqual(beforeLaunch.calls, [])
  assert.deepEqual(beforeLaunch.cleanups, [])

  const setup = Promise.withResolvers()
  const installing = fixture({
    state: { downloaded: true }, commands: { install: () => setup.promise },
  })
  await installing.request('install')
  assert.deepEqual(installing.calls, ['install'])
  await installing.shutdown()
  assert.deepEqual(installing.cleanups, [])
  setup.resolve()
})

test('重启旧实例中途退出，等待停止且不再启动替代进程', async () => {
  const stopping = Promise.withResolvers()
  const { request, status, calls, cleanups, shutdown } = fixture({
    state: { installed: true }, probe: async () => true, identify: async () => instanceId,
    commands: { stop: () => stopping.promise },
  })
  await status(true)
  await request('restart', 'POST', instanceHeaders)
  const done = shutdown()
  assert.equal(await Promise.race([done.then(() => 'done'), setImmediate('waiting')]), 'waiting')
  stopping.resolve()
  await done
  assert.deepEqual(calls, ['stop'])
  assert.deepEqual(cleanups, [])
})

test('本次启动的后台已手动停止或结果未确认，关闭均不再发出停止请求', async () => {
  await Promise.all([true, false].map(async success => {
    let online = false
    const ready = Promise.withResolvers()
    const stop = Promise.withResolvers()
    const { request, status, calls, cleanups, shutdown } = fixture({
      state: { installed: true },
      probe: async () => { if (online) ready.resolve(); return online },
      identify: async () => instanceId,
      commands: {
        start() { online = true; return instanceId },
        async stop() {
          await stop.promise
          if (!success) throw new Error('private failure')
          online = false
        },
      },
    })
    await request('start')
    await ready.promise
    await setImmediate()
    assert.equal((await status(true)).instanceId, instanceId)
    await request('stop', 'POST', instanceHeaders)
    const done = shutdown()
    stop.resolve()
    if (success) await done
    else await assert.rejects(done, { message: '未能确认 Orca 已停止，请重新检测。' })
    assert.deepEqual(calls, ['start', 'stop'])
    assert.deepEqual(cleanups, [])
  }))
})

test('退出清理失败只返回安全错误，重入不会重复尝试', async () => {
  const { request, cleanups, shutdown } = fixture({
    state: { installed: true },
    commands: {
      start: () => instanceId,
      stopOwned() { throw new Error('private path') },
    },
  })
  await request('start')
  for (let i = 0; i < 2; i++) {
    await assert.rejects(shutdown(), { message: '未能确认 Orca 已停止，请重新检测。' })
  }
  assert.deepEqual(cleanups, [instanceId])
})

test('停止失败时不继续重启，即使原服务仍在线也保留失败提示', async () => {
  const { status, request, calls } = fixture({
    probe: async () => true,
    identify: async () => instanceId,
    commands: { stop() { throw new Error('private process detail') } },
  })
  assert.equal((await status(true)).canStop, true)
  assert.equal((await request('restart', 'POST', instanceHeaders)).status, 202)
  const failed = await status()
  assert.equal(failed.operation, null)
  assert.equal(failed.available, true)
  assert.ok(failed.error)
  assert.doesNotMatch(failed.error, /private process detail/)
  assert.equal((await status(true)).error, failed.error)
  assert.deepEqual(calls, ['stop'])
})

test('网页服务就绪时跳过系统检测和本机操作', async () => {
  let detections = 0
  const { status, request, calls } = fixture({
    probe: async () => true,
    detect: async () => { detections++ },
  })
  assert.deepEqual(await status(), {
    installed: true, running: true, downloaded: false, available: true,
    supported: true, operation: null,
  })
  for (const action of ['start', 'download', 'install']) await request(action)
  assert.equal(detections, 0)
  assert.deepEqual(calls, [])
})

test('操作前重查状态，跳过不适用或已完成的命令', async () => {
  for (const [state, ignored] of [
    [{ supported: false }, ['download', 'install', 'start']],
    [{}, ['install', 'start']],
    [{ downloaded: true }, ['download', 'start']],
    [{ installed: true }, ['download', 'install']],
    [{ installed: true, running: true }, ['start', 'install', 'download']],
  ]) {
    const { request, status, calls } = fixture({ state })
    for (const action of ignored) await request(action)
    assert.deepEqual(calls, [])
    assert.equal((await status()).operation, null)
  }
})

test('下载期间重复请求合并，其他操作冲突，完成后可安装', async () => {
  const pending = Promise.withResolvers()
  let report
  const { request, status, calls } = fixture({ commands: {
    async download(local, update) {
      report = update
      await pending.promise
      local.downloaded = true
    },
    install(local) { local.installed = true },
  } })
  try {
    assert.equal((await request('download')).status, 202)
    assert.equal((await status()).operation, 'download')
    assert.deepEqual((await status()).downloadProgress, { phase: 'preparing', received: 0, total: null })
    report({ phase: 'downloading', received: 128, total: 1024, path: 'sensitive local directory' })
    assert.equal((await request('download')).status, 202)
    assert.deepEqual((await status(true)).downloadProgress, { phase: 'downloading', received: 128, total: 1024 })
    report({ phase: 'retrying', received: 0, total: null })
    assert.deepEqual((await status()).downloadProgress, { phase: 'retrying', received: 0, total: null })
    report({ phase: 'verifying', received: 1024, total: null })
    assert.equal((await status()).downloadProgress.phase, 'verifying')
    assert.equal((await request('install')).status, 409)
    assert.deepEqual(calls, ['download'])
  } finally {
    pending.resolve()
    await setImmediate()
  }
  assert.equal((await status()).downloaded, true)
  assert.equal((await status()).downloadProgress, undefined)
  assert.equal((await request('install')).status, 202)
  const installed = await status()
  assert.equal(installed.installed, true)
  assert.equal(installed.operation, null)
  assert.deepEqual(calls, ['download', 'install'])
})

test('失败的进度不会泄露到下一次下载，迟到的旧任务报告无效', async () => {
  const pending = Promise.withResolvers()
  let stale
  const { request, status } = fixture({ commands: {
    async download(local, report) {
      if (!stale) {
        stale = report
        report({ phase: 'downloading', received: 20, total: 200 })
        throw new Error('private failure')
      }
      await pending.promise
      local.downloaded = true
    },
  } })
  await request('download')
  const failed = await status()
  assert.equal(failed.downloadProgress, undefined)
  assert.match(failed.error, /下载失败/)
  await request('download')
  stale({ phase: 'downloading', received: 199, total: 200 })
  const again = await status()
  assert.equal(again.error, undefined)
  assert.deepEqual(again.downloadProgress, { phase: 'preparing', received: 0, total: null })
  pending.resolve()
  await setImmediate()
  assert.equal((await status()).downloaded, true)
})

test('已安装且关闭时可启动，直到网页服务可用才结束操作', { timeout: 5000 }, async () => {
  let ready = false
  const probed = Promise.withResolvers()
  const { request, status, calls } = fixture({
    state: { installed: true },
    probe: async () => {
      if (ready) probed.resolve()
      return ready
    },
    commands: { start(local) { local.running = true } },
  })
  const stopped = await status()
  assert.equal(stopped.installed, true)
  assert.equal(stopped.running, false)
  assert.equal((await request('start')).status, 202)
  const starting = await status()
  ready = true
  assert.equal(starting.operation, 'start')
  assert.equal(starting.running, true)
  assert.equal(starting.available, false)
  await probed.promise
  const connected = await status()
  assert.equal(connected.available, true)
  assert.equal(connected.operation, null)
  assert.deepEqual(calls, ['start'])
})

test('安装目录不可读时报告权限问题，不触发重新下载', async () => {
  const { request, calls } = fixture({ detect: async () => {
    throw Object.assign(new Error('无法读取安装目录'), { code: 'access-denied' })
  } })
  const failed = await request('status', 'GET')
  assert.equal(failed.status, 503)
  assert.deepEqual(failed.body, { code: 'access-denied', error: '无法读取安装目录' })
  await request('download')
  assert.deepEqual(calls, [])
})

test('检测失败返回 503，下次检查可恢复', async () => {
  let attempts = 0
  const { request, status } = fixture({ detect: async () => {
    if (++attempts === 1) throw new Error('internal detail')
    return { installed: true }
  } })
  const failed = await request('status', 'GET')
  assert.equal(failed.status, 503)
  assert.match(failed.body.error, /无法检查/)
  assert.equal((await status()).installed, true)
})

test('返回已知安装错误，隐藏系统异常细节，允许重试并清除错误', async () => {
  let attempts = 0
  const { request, status, calls } = fixture({
    state: { downloaded: true },
    commands: { install(local) {
      attempts++
      if (attempts === 1) throw Object.assign(new Error('需要重新下载'), { code: 'invalid-installer' })
      if (attempts === 2) throw new Error('internal detail')
      local.installed = true
    } },
  })
  await request('install')
  assert.equal((await status()).error, '需要重新下载')
  await request('install')
  const failed = await status()
  assert.match(failed.error, /安装/)
  assert.doesNotMatch(failed.error, /internal detail/)
  assert.equal(failed.operation, null)
  await request('install')
  const success = await status()
  assert.equal(success.error, undefined)
  assert.equal(success.installed, true)
  assert.deepEqual(calls, ['install', 'install', 'install'])
})
