import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createOrcaService } from '../../backend/src/orca/service.mjs'

const host = '127.0.0.1:5174'
const headers = {
  host, origin: 'http://' + host, 'x-yy-action': '1', 'sec-fetch-site': 'same-origin', 'content-length': '0',
}
const synthetic = {
  v: 2, scope: 'runtime', endpoint: 'ws://127.0.0.1:6768',
  deviceToken: 'ab'.repeat(24), publicKeyB64: Buffer.alloc(32, 17).toString('base64'),
  pairedDeviceId: '00000000-0000-4000-8000-000000000001',
}
function offer(changes = {}) {
  return 'orca://pair?code=' + Buffer.from(JSON.stringify({ ...synthetic, ...changes })).toString('base64url')
}

// All calls, including the local CLI and status checks, stay in memory.
function fixture({ probe = async () => true, pair = async () => offer(), openDesktop, closeDesktop, start,
  running = false, inspectDesktop,
  identify = async () => null } = {}) {
  const calls = []
  const service = createOrcaService({
    probe, detect: async () => ({ installed: true, running, supported: true }),
    identify,
    inspectDesktop: async options => { calls.push('inspect'); return inspectDesktop(options) },
    closeDesktop: async (...args) => { calls.push('close'); return closeDesktop(...args) },
    stopOwned: async () => { calls.push('release') },
    openDesktop: openDesktop ?? (async () => { calls.push('desktop') }),
    commands: { start: async () => { calls.push('start'); return start?.() } },
    pair: async (...args) => { calls.push('pair'); return pair(...args) },
  })
  async function request(action = 'pair', method = 'POST', overrides = {}, disconnected = () => false) {
    const result = { headers: {} }
    await service({ url: '/api/orca/' + action, method, headers: { ...headers, ...overrides } }, {
      get destroyed() { return disconnected() },
      setHeader(key, value) { result.headers[key] = value },
      writeHead(status, values) {
        result.status = status
        Object.assign(result.headers, values)
        return this
      },
      end(text) { result.body = JSON.parse(text) },
    }, () => assert.fail('Unknown route: ' + action))
    if (!disconnected()) assert.equal(result.headers['Cache-Control'], 'no-store')
    return result
  }
  return { request, calls, shutdown: service.shutdown }
}

test('仅显式同源操作签发本机配对，轮询与管理接口不返回授权', async () => {
  const { request, calls } = fixture()
  for (const action of ['status', 'status?manage=1']) assert.equal((await request(action, 'GET')).status, 200)
  assert.deepEqual(calls, [])
  const result = await request()
  assert.equal(result.status, 200)
  assert.deepEqual(result.body, { ok: true, pairing: offer() })
  for (const action of ['status', 'status?manage=1']) {
    const status = await request(action, 'GET')
    assert.equal(status.body.available, true)
    assert.doesNotMatch(JSON.stringify(status), /orca:\/\/pair|deviceToken|pairing/i)
  }
  assert.deepEqual(calls, ['pair'])
})

const desktopId = '8123-638921997000000000'
const startedId = '8234-638921997000000100'
const switchRoute = 'switch-and-pair'
function sharedDesktop(overrides = {}) {
  let launched = false
  const f = fixture({
    closeDesktop: async (id, active, options) => {
      assert.equal(id, desktopId)
      assert.equal(active(), true)
      assert.equal(options.allowIdlePort, false)
    },
    start: async () => { launched = true; return startedId },
    identify: async () => startedId,
    pair: async (active, id) => {
      if (!launched) throw Object.assign(new Error('private'), { code: 'desktop-running', instanceId: desktopId })
      assert.equal(id, startedId)
      assert.ok(active())
      return offer()
    },
    ...overrides,
  })
  async function prompt() {
    const result = await f.request()
    assert.equal(result.status, 409)
    assert.equal(result.body.code, 'desktop-running')
    assert.ok(result.body.confirmId)
    return { 'x-yy-confirmation': result.body.confirmId }
  }
  return { ...f, prompt }
}

test('确认后一次完成正常退出、启动、复核和配对。拒绝并发、重复确认和状态泄漏', async () => {
  const gate = Promise.withResolvers()
  const f = sharedDesktop({ closeDesktop: async (id, active) => {
    assert.equal(id, desktopId)
    assert.ok(active())
    await gate.promise
  } })
  const confirmation = await f.prompt()
  assert.deepEqual(f.calls, ['pair'])
  const pending = f.request(switchRoute, 'POST', confirmation)
  try {
    const status = (await f.request('status?manage=1', 'GET')).body
    assert.equal(status.operation, switchRoute)
    assert.equal(status.canStop, false)
    assert.doesNotMatch(JSON.stringify(status), /confirmId|8123-|orca:\/\/pair|deviceToken/)
    for (const action of [switchRoute, 'pair', 'desktop', 'start', 'restart', 'stop']) {
      assert.equal((await f.request(action, 'POST', confirmation)).status, 409)
    }
    assert.deepEqual(f.calls, ['pair', 'close'])
  } finally { gate.resolve() }
  assert.deepEqual((await pending).body, { ok: true, pairing: offer() })
  assert.equal((await f.request(switchRoute, 'POST', confirmation)).status, 409)
  const state = (await f.request('status?manage=1', 'GET')).body
  assert.equal(state.operation, null)
  assert.equal(state.ownedBySession, true)
  await f.shutdown()
  assert.deepEqual(f.calls, ['pair', 'close', 'start', 'pair', 'release'])
})

test('确认仅对最新的同源空 POST 生效，拒绝旧确认、过期、跨站、伪造及请求体', async t => {
  const f = sharedDesktop()
  const stale = await f.prompt()
  const current = await f.prompt()
  for (const [action, method, options] of [
    [switchRoute, 'GET', current], [switchRoute, 'POST', {}], [switchRoute, 'POST', stale],
    [switchRoute, 'POST', { 'x-yy-confirmation': desktopId }],
    [switchRoute, 'POST', { ...current, 'x-yy-action': undefined }],
    [switchRoute, 'POST', { ...current, host: 'localhost:5174', origin: 'http://localhost:5174' }],
    [switchRoute, 'POST', { ...current, 'sec-fetch-site': 'cross-site' }],
    [switchRoute, 'POST', { ...current, 'content-length': '1' }],
    [switchRoute + '?instance=other', 'POST', current],
  ]) assert.ok((await f.request(action, method, options)).status >= 400)
  t.mock.method(performance, 'now', () => Number.MAX_SAFE_INTEGER)
  assert.equal((await f.request(switchRoute, 'POST', current)).status, 409)
  assert.deepEqual(f.calls, ['pair', 'pair'])
})

test('拒绝关闭、实例替换、启动失败时不继续、不强退、不复用确认', async () => {
  for (const [overrides, expected] of [
    [{ closeDesktop: async () => { throw Object.assign(new Error(offer()), { code: 'desktop-close-failed' }) } }, ['close']],
    [{ closeDesktop: async () => { throw Object.assign(new Error('private'), { code: 'not-managed' }) } }, ['close']],
    [{ start: async () => undefined }, ['close', 'start']],
    [{ identify: async () => desktopId }, ['close', 'start']],
  ]) {
    const f = sharedDesktop(overrides)
    const confirmation = await f.prompt()
    const result = await f.request(switchRoute, 'POST', confirmation)
    assert.ok(result.status >= 400)
    assert.doesNotMatch(JSON.stringify(result), /private|orca:\/\/pair|deviceToken/)
    assert.equal((await f.request(switchRoute, 'POST', confirmation)).status, 409)
    assert.deepEqual(f.calls, ['pair', ...expected])
  }
})

test('关闭窗口途中浏览器断开或 YY 退出，停止后续启动和配对', async () => {
  for (const exit of [true, false]) {
    const gate = Promise.withResolvers()
    let gone = false
    let stillActive
    const f = sharedDesktop({ closeDesktop: async (_, active) => { await gate.promise; stillActive = active() } })
    const pending = f.request(switchRoute, 'POST', await f.prompt(), () => gone)
    const shutdown = exit ? f.shutdown() : undefined
    gone = !exit
    gate.resolve()
    await shutdown
    const result = await pending
    assert.equal(stillActive, false)
    assert.equal(result.status, exit ? 503 : undefined)
    assert.deepEqual(f.calls, ['pair', 'close'])
  }
})

test('配对拒绝跨站、缺少操作标记、外部主机、参数和请求体', async () => {
  const { request, calls } = fixture()
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const result = await request('pair', method)
    assert.equal(result.status, 405)
    assert.equal(result.headers.Allow, 'POST')
  }
  for (const invalid of [
    { host: 'example.invalid:5174', origin: 'http://example.invalid:5174' },
    { origin: 'http://127.0.0.1:6768' },
    { origin: undefined },
    { 'sec-fetch-site': 'cross-site' },
    { 'x-yy-action': undefined },
    { 'x-yy-action': '0' },
  ]) assert.equal((await request('pair', 'POST', invalid)).status, 403)
  assert.ok((await request('pair?address=example.invalid')).status >= 400)
  assert.ok((await request('pair', 'POST', { 'content-length': '42' })).status >= 400)
  assert.ok((await request('pair', 'POST', { 'content-length': undefined, 'transfer-encoding': 'chunked' })).status >= 400)
  assert.deepEqual(calls, [])
})

test('配对与其他后台操作互斥，并发请求不能重复签发或共享同一个链接', async () => {
  const gate = Promise.withResolvers()
  const { request, calls } = fixture({ pair: async () => gate.promise })
  const first = request()
  await setImmediate()
  try {
    assert.deepEqual(calls, ['pair'])
    for (const action of ['pair', 'desktop', 'start']) {
      const result = await request(action)
      assert.equal(result.status, 409)
      assert.equal(result.body.pairing, undefined)
    }
    assert.deepEqual(calls, ['pair'])
  } finally {
    gate.resolve(offer())
  }
  assert.equal((await first).status, 200)
  const other = Promise.withResolvers()
  const desktop = fixture({ openDesktop: async () => other.promise })
  const opening = desktop.request('desktop')
  assert.equal((await desktop.request()).status, 409)
  other.resolve()
  assert.equal((await opening).status, 200)
  assert.deepEqual(desktop.calls, [])
})

test('网页不可达或工作台已退出时不调用配对命令', async () => {
  const { request, calls, shutdown } = fixture({ probe: async () => false })
  assert.ok((await request()).status >= 400)
  await shutdown()
  assert.equal((await request()).status, 503)
  assert.deepEqual(calls, [])
})

test('仅有桌面窗口时轮询不验签或配对，点击连接只检查窗口，确认后才切换并配对新后台', async () => {
  let online = false
  const f = sharedDesktop({
    probe: async () => online, running: true,
    inspectDesktop: async options => {
      assert.deepEqual(options, { allowIdlePort: true })
      return desktopId
    },
    closeDesktop: async (id, active, options) => {
      assert.equal(id, desktopId)
      assert.ok(active())
      assert.deepEqual(options, { allowIdlePort: true })
    },
    start: async () => { online = true; return startedId },
    pair: async (active, id) => {
      assert.ok(online && active())
      assert.equal(id, startedId)
      return offer()
    },
  })
  const state = (await f.request('status', 'GET')).body
  assert.ok(state.running && !state.available)
  assert.deepEqual(f.calls, [])
  const confirmation = await f.prompt()
  assert.deepEqual(f.calls, ['inspect'])
  assert.doesNotMatch(JSON.stringify((await f.request('status', 'GET')).body), /confirmId|allowIdlePort|8123-/)
  assert.deepEqual((await f.request(switchRoute, 'POST', confirmation)).body, { ok: true, pairing: offer() })
  assert.equal((await f.request(switchRoute, 'POST', confirmation)).status, 409)
  assert.deepEqual(f.calls, ['inspect', 'close', 'start', 'pair'])
})

test('桌面端网页不可达，端口或窗口无法核实、确认后实例变化均不启动或配对', async () => {
  for (const changed of [false, true]) {
    const reject = () => { throw Object.assign(new Error('private'), { code: 'unverified-listener' }) }
    const f = sharedDesktop({
      probe: async () => false, running: true,
      inspectDesktop: changed ? () => desktopId : reject, closeDesktop: reject,
    })
    const result = changed ? await f.request(switchRoute, 'POST', await f.prompt()) : await f.request()
    assert.equal(result.status, 409)
    assert.match(result.body.error, /端口/)
    assert.doesNotMatch(JSON.stringify(result), /private|confirmId|8123-|orca:\/\/pair/)
    assert.deepEqual(f.calls, changed ? ['inspect', 'close'] : ['inspect'])
  }
})

test('网页未就绪，检查桌面端期间 YY 退出时不发放切换确认', async () => {
  const gate = Promise.withResolvers()
  const f = sharedDesktop({ probe: async () => false, running: true, inspectDesktop: () => gate.promise })
  const pending = f.request()
  await setImmediate()
  await f.shutdown()
  gate.resolve(desktopId)
  const result = await pending
  assert.equal(result.status, 503)
  assert.equal(result.body.confirmId, undefined)
  assert.deepEqual(f.calls, ['inspect'])
})

test('退出时终止未签发的配对并丢弃迟到的链接', async () => {
  for (const waitFor of ['probe', 'pair']) {
    const gate = Promise.withResolvers()
    const { request, calls, shutdown } = fixture({ [waitFor]: () => gate.promise })
    const result = request()
    await setImmediate()
    await shutdown()
    gate.resolve(waitFor === 'pair' ? offer() : true)
    const response = await result
    assert.equal(response.status, 503)
    assert.equal(response.body.pairing, undefined)
    assert.deepEqual(calls, waitFor === 'pair' ? ['pair'] : [])
  }
})

test('配对超时按阶段返回可操作的提示，既不自动重试也不回传异常文本', async () => {
  for (const [code, pattern] of [
    ['pair-check-timeout', /配对前安全检查.*还没有申请/],
    ['pair-command-timeout', /未及时返回配对结果/],
    ['pair-recheck-timeout', /配对后安全复核.*未向浏览器交付/],
  ]) {
    const { request, calls } = fixture({ pair: async () => { throw Object.assign(new Error(offer()), { code }) } })
    const { status, body } = await request()
    assert.equal(status, 504)
    assert.equal(body.code, code)
    assert.match(body.error, pattern)
    assert.doesNotMatch(JSON.stringify(body), /orca:\/\/pair|deviceToken/)
    assert.deepEqual(calls, ['pair'])
  }
})

test('配对结果必须是本机有效运行时链接，异常和状态不外泄 CLI 输出', async () => {
  const invalidLinks = [
    'not-an-offer', 'orca://pair?code=invalid', offer().replace('orca:', 'https:'),
    offer({ v: 1 }), offer({ scope: 'mobile' }), offer({ scope: undefined }),
    offer({ endpoint: 'ws://example.invalid:6768' }), offer({ endpoint: 'ws://127.0.0.1:6769' }),
    offer({ endpoint: 'ws://127.0.0.1:6768@other.invalid/' }),
    offer({ deviceToken: '' }), offer({ publicKeyB64: '' }),
  ]
  const marker = 'private-cli-output'
  const failure = async () => { throw Object.assign(new Error(marker + offer()), { code: 'pair-failed' }) }
  for (const pair of [...invalidLinks.map(value => async () => value), failure]) {
    const { request, calls } = fixture({ pair })
    const result = await request()
    assert.ok(result.status >= 400)
    assert.equal(typeof result.body.error, 'string')
    const status = await request('status', 'GET')
    const output = JSON.stringify([result, status])
    assert.doesNotMatch(output, /orca:\/\/pair|deviceToken|private-cli-output|not-an-offer|example\.invalid/i)
    assert.ok(!output.includes(synthetic.deviceToken))
    assert.equal(result.body.pairing, undefined)
    assert.deepEqual(calls, ['pair'])
  }
})
