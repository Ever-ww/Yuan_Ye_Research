import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { connect, createOnce, disconnect, listen } from '../../backend/src/orca/orca-live.cjs'

const endpoint = 'ws://127.0.0.1:6768'
const runtimeId = 'fixture'
const live = { runtimeId, pairedDeviceId: 'only-this-device', endpoint }
const result = data => ({ ok: true, _meta: { runtimeId }, result: data })

// In-memory socket. No real Orca instance, user data, network or API keys.
function fixture() {
  const calls = []
  const sockets = []
  const requests = []
  const request = Promise.withResolvers()
  const api = {
    parse: () => ({ ...live, scope: 'runtime' }),
    connection: () => live,
    handshake: () => ({ framing: 'v2', helloText: () => 'hello', channel: { sealText: text => text } }),
    request: (_, id, method, params) => ({ id, method, params }),
    WebSocket: class extends EventEmitter {
      constructor(address, opts) {
        super()
        assert.equal(address, endpoint)
        assert.equal(opts.followRedirects, false)
        sockets.push(this)
        queueMicrotask(() => this.emit('open'))
      }
      terminate() { this.terminated = true }
      send(data) {
        if (data === 'hello') this.emit('message', 'ready')
        else if (data.method === 'status.get') this.emit('message', result({ runtimeId }))
        else {
          requests.push(data)
          request.resolve(data)
        }
      }
    },
    Router: class {
      constructor(options) { this.options = options }
      handleFrame(frame) {
        if (frame === 'ready') this.options.sendRequestedRpc()
        else this.options.finishResponse(frame)
      }
    },
    readFrame: data => data,
  }
  async function call(method, params, options) {
    calls.push({ method, params, options })
    if (method === 'status.get') return { runtimeId }
    if (method === 'pairing.createOffer') {
      return { available: true, endpoint, scope: 'runtime', deviceId: live.pairedDeviceId, pairingUrl: 'test-only' }
    }
    if (method === 'pairing.revokeDevice') return { status: 'revoked' }
    assert.fail(method)
  }
  return { api, sockets, requests, request: request.promise, call, calls }
}

const creation = { name: '小释', agent: 'codex', seed: { purpose: '解答问题' } }
const created = result({ bot: { id: 'fixture-bot', name: '小释' } })

test('小编与小释不可互换授权目标，小编仅临时连接一次且在回执不明时也撤销', async () => {
  for (const name of ['小编', '小释']) {
    const { api, sockets, request, requests, call, calls } = fixture()
    const writer = {...creation,name:'小编'}
    await assert.rejects(createOnce(call,api,creation,'小编'),/name/)
    await assert.rejects(createOnce(call,api,writer,'小释'),/name/)
    await assert.rejects(createOnce(call,api,{}),/name/)
    assert.equal(calls.length,0)
    const done = createOnce(call,api,writer,'小编')
    await request
    sockets[1].emit('message', result({bot:{id:'writer',name}}))
    assert.deepEqual(await done,{state:name==='小编'?'created':'unknown'})
    assert.equal(requests.length,1)
    assert.deepEqual(requests[0].params,writer)
    assert.equal(calls.at(-1).method,'pairing.revokeDevice')
    assert.deepEqual(calls.at(-1).params,{deviceId:live.pairedDeviceId})
  }
})

test('小释单次创建连接拒绝其他 Bot 名称，不申请授权', async () => {
  const { api, sockets, call, calls } = fixture()
  await assert.rejects(createOnce(call, api, { ...creation, name: 'other' }, '小释'), /name/)
  assert.deepEqual(calls, [])
  assert.deepEqual(sockets, [])
})

test('小释仅发送一次创建请求，无论成功、拒绝或丢失回执都立即撤销此次配对', async () => {
  for (const [frame, state] of [
    [created, 'created'],
    [{ ok: false, _meta: { runtimeId } }, 'rejected'],
    [null, 'unknown'],
    [{ ...created, _meta: { runtimeId: 'different-host' } }, 'unknown'],
    [result({ bot: { id: 'other', name: '小译' } }), 'unknown'],
    [result({ bot: { name: '小释' } }), 'unknown'],
  ]) {
    const { api, sockets, request, requests, call, calls } = fixture()
    const creationResult = createOnce(call, api, creation, '小释')
    const sent = await request
    assert.equal(sockets.length, 2)
    assert.ok(sockets[0].terminated)
    // A duplicate ready notification must not repeat the mutation.
    sockets[1].emit('message', 'ready')
    if (frame) sockets[1].emit('message', frame)
    else sockets[1].emit('close')
    assert.deepEqual(await creationResult, { state })
    assert.deepEqual(requests, [{ id: sent.id, method: 'bots.create', params: creation }])
    assert.ok(sockets.every(socket => socket.terminated))
    assert.deepEqual(calls.map(c => c.method), ['status.get', 'pairing.createOffer', 'pairing.revokeDevice'])
    assert.equal(calls[1].params.grantDesktopControl, false)
    assert.deepEqual(calls[2].params, { deviceId: live.pairedDeviceId })
  }
})

test('创建或握手后撤销失败时只返回待撤销标识，保留真实创建结果', async () => {
  for (const handshakeFails of [true, false]) {
    const { api, call, requests, request, sockets } = fixture()
    const failedCleanup = (method, ...args) => method === 'pairing.revokeDevice' ? { status: 'cleanup_failed' } : call(method, ...args)
    if (handshakeFails) api.handshake = () => { throw Error('handshake') }
    const pending = createOnce(failedCleanup, api, creation, '小释')
    if (!handshakeFails) {
      await request
      sockets[1].emit('message', created)
    }
    assert.deepEqual(await pending, {
      state: handshakeFails ? 'unavailable' : 'created',
      pendingDisconnect: { endpoint, pairedDeviceId: live.pairedDeviceId },
    })
    assert.equal(requests.length, handshakeFails ? 0 : 1)
  }
})

test('显式连接固定本机、无桌面控制，单独核验并仅撤销本次新设备', async () => {
  const { api, sockets, call, calls } = fixture()
  assert.deepEqual(await connect(call, api), { live })
  assert.ok(sockets[0].terminated)
  assert.deepEqual(calls[1], {
    method: 'pairing.createOffer', options: { preflightRuntimeId: runtimeId },
    params: { scope: 'runtime', address: '127.0.0.1', relay: false, rotate: true, grantDesktopControl: false },
  })
  assert.deepEqual(await disconnect(call, live), { disconnected: true })
  assert.deepEqual(calls.at(-1).params, { deviceId: live.pairedDeviceId })
  assert.equal(calls.at(-1).method, 'pairing.revokeDevice')
  await assert.rejects(disconnect(async () => ({ status: 'cleanup_failed' }), live))
  assert.deepEqual(await disconnect(async () => ({ status: 'not_found' }), live), { disconnected: true })
})

test('拒绝异地地址或不匹配的设备，回收刚签发的授权，不重试', async () => {
  for (const mismatch of [{ endpoint: 'ws://example.invalid/' }, { pairedDeviceId: 'other' }]) {
    const { api, sockets, call, calls } = fixture()
    api.parse = () => ({ ...live, scope: 'runtime', ...mismatch })
    await assert.rejects(connect(call, api))
    assert.equal(sockets.length, 0)
    assert.deepEqual(calls.map(c => c.method), ['status.get', 'pairing.createOffer', 'pairing.revokeDevice'])
    assert.deepEqual(calls.at(-1).params, { deviceId: live.pairedDeviceId })
  }
})

test('握手与清理都失败时只保留新设备标识以供重试撤销', async () => {
  const { api, call } = fixture()
  api.handshake = () => { throw Error('handshake') }
  const failing = (method, ...args) => method === 'pairing.revokeDevice' ? { status: 'cleanup_failed' } : call(method, ...args)
  assert.deepEqual(await connect(failing, api), { pendingDisconnect: { endpoint, pairedDeviceId: live.pairedDeviceId } })
})

test('独立订阅注册可见文本，逐帧转交相同会话，取消后不再交付', async () => {
  const { api, sockets, request } = fixture()
  const updates = []
  const controller = new AbortController()
  const watching = listen(api, live, 'chat', e => updates.push(e), controller.signal)
  const { method, params } = await request
  assert.equal(method, 'agentSession.subscribe')
  assert.equal(params.sessionId, 'chat')
  assert.equal(params.capabilities.textAppend, 1)
  const viewer = params.capabilities.liveTextViewer
  assert.equal(viewer.shown, true)
  assert.equal(viewer.seq, 1)
  assert.ok(viewer.id.length >= 16)
  const message = (type, sessionId = 'chat') => sockets[0].emit('message', result({ type, sessionId }))
  message('snapshot')
  message('batch', 'other')
  message('batch')
  message('batch')
  assert.equal(updates.length, 3)
  controller.abort()
  await watching
  message('batch')
  assert.equal(updates.length, 3)
  assert.ok(sockets[0].terminated)
})

test('网络中断、拒绝订阅、运行时不符或订阅结束时安全退出', async () => {
  for (const frame of [null, { ok: false }, { ...result({}), _meta: { runtimeId: 'other' } }, result({ type: 'end' })]) {
    const { api, sockets, request } = fixture()
    const updates = []
    const watching = listen(api, live, 'chat', e => updates.push(e))
    await request
    if (frame) sockets[0].emit('message', frame)
    else sockets[0].emit('close')
    await assert.rejects(watching, /live/)
    assert.ok(sockets[0].terminated)
    assert.equal(updates.length, 0)
  }
})
