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
function fixture({ probe = async () => true, pair = async () => offer(), openDesktop } = {}) {
  const calls = []
  const service = createOrcaService({
    probe, detect: async () => ({ installed: true, running: false, supported: true }),
    identify: async () => null,
    openDesktop: openDesktop ?? (async () => { calls.push('desktop') }),
    commands: { start: async () => { calls.push('start') } },
    pair: async () => { calls.push('pair'); return pair() },
  })
  async function request(action = 'pair', method = 'POST', overrides = {}) {
    const result = { headers: {} }
    await service({ url: '/api/orca/' + action, method, headers: { ...headers, ...overrides } }, {
      setHeader(key, value) { result.headers[key] = value },
      writeHead(status, values) {
        result.status = status
        Object.assign(result.headers, values)
        return this
      },
      end(text) { result.body = JSON.parse(text) },
    }, () => assert.fail('Unknown route: ' + action))
    assert.equal(result.headers['Cache-Control'], 'no-store')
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
