import assert from 'node:assert/strict'
import test from 'node:test'
import { createNoteCreation, identity } from '../../backend/src/note/agent-creation.mjs'

const catalog = {
  defaultAgent: 'codex',
  agents: [{
    id: 'codex', permissions: ['ask'],
    models: [{ id: 'demo', label: 'Demo', efforts: [{ id: 'low', label: 'Low' }] }],
  }],
}
const form = { confirm: true, purpose: identity }
const device = { endpoint: 'ws://127.0.0.1:6768', pairedDeviceId: 'temporary-device' }

function fixture() {
  const created = [], revoked = []
  const host = {
    botsEnabled: true, bots: [],
    creationOptions: () => ({ ...catalog, privateData: 'redacted' }),
    call(method, args) {
      if (method === 'bots.list') return host
      if (method !== 'pairing.revokeDevice') throw Error('Unexpected method ' + method)
      revoked.push(args)
      return { status: host.status }
    },
    createBot(creation) {
      created.push(creation)
      return host.reply ?? { state: 'created' }
    },
  }
  return { host, created, revoked, service: createNoteCreation(() => host) }
}

test('Note creation exposes only catalog choices and rejects unconfirmed or invalid fields without pairing', async () => {
  const { service, created, revoked } = fixture()
  assert.deepEqual(await service.options(), { ...catalog, pendingDisconnect: false })
  for (const change of [
    { confirm: false }, { confirm: 'true' }, { confirm: undefined }, { purpose: ' ' }, { purpose: 'a'.repeat(1001) },
    { name: '其他' }, { hostId: 'remote' }, { live: device }, { agent: 'missing' },
    { agent: 'codex', model: 'demo\ninvalid' }, { model: 'demo' }, { agent: 'codex', permissionMode: 'auto' },
    { agent: 'codex', model: 'demo', effort: 'high' },
  ]) {
    assert.equal((await service.create({ ...form, ...change })).state, 'rejected')
  }
  assert.deepEqual(created, [])
  assert.deepEqual(revoked, [])
})

test('Note uses the local 小记 identity and checked Orca choices, without duplicating a paused Bot', async () => {
  const { service, host, created } = fixture()
  host.botsEnabled = false
  assert.equal((await service.create(form)).state, 'unavailable')
  host.botsEnabled = true
  host.bots = [{ name: '小记', hostId: 'local', paused: true }]
  assert.equal((await service.create(form)).state, 'existing')
  host.bots = [{ name: '小记', hostId: 'remote' }]
  const result = await service.create({ ...form, agent: 'codex', model: 'demo', effort: 'low', permissionMode: 'ask' })
  assert.deepEqual(result, { state: 'created', pendingDisconnect: false })
  assert.deepEqual(created, [{
    name: '小记', agent: 'codex', seed: { purpose: identity },
    launch: { model: 'demo', options: { effort: 'low' } }, permissionMode: 'ask',
  }])
})

test('Note never repeats an in-flight or unacknowledged creation, including after a rejected request', async () => {
  const { service, host, created } = fixture()
  const reply = Promise.withResolvers()
  host.reply = reply.promise
  const first = service.create(form)
  assert.equal((await service.create(form)).state, 'unavailable')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(created, [{ name: '小记', agent: 'codex', seed: { purpose: identity } }])
  reply.reject(Error('receipt lost'))
  assert.equal((await first).state, 'unknown')
  assert.equal((await service.create({ ...form, confirm: false })).state, 'rejected')
  assert.equal((await service.create(form)).state, 'unknown')
  host.bots = [{ name: '小记', hostId: 'local' }]
  assert.equal((await service.create(form)).state, 'existing')
  assert.equal(created.length, 1)
})

test('Note keeps failed temporary revocation private and retries only its own device', async () => {
  const { service, host, created, revoked } = fixture()
  host.reply = { state: 'created', pendingDisconnect: { ...device, privateData: 'redacted' } }
  assert.deepEqual(await service.create(form), { state: 'created', pendingDisconnect: true })
  assert.deepEqual(await service.options(), { ...catalog, pendingDisconnect: true })
  assert.equal((await service.create(form)).state, 'unavailable')
  assert.equal(created.length, 1)
  assert.deepEqual(await service.disconnect(), { pendingDisconnect: true })
  assert.equal(service.pending(), true)
  host.status = 'not_found'
  await Promise.all([service.disconnect(), service.disconnect()])
  assert.equal(service.pending(), false)
  assert.deepEqual(revoked, [{ deviceId: device.pairedDeviceId }, { deviceId: device.pairedDeviceId }])
})

test('Note shutdown waits for pending creation and reports unresolved temporary revocation', async () => {
  const { service, host, revoked } = fixture()
  const reply = Promise.withResolvers()
  host.reply = reply.promise
  const creation = service.create(form)
  await new Promise(resolve => setImmediate(resolve))
  const closing = service.shutdown()
  reply.resolve({ state: 'unknown', pendingDisconnect: device })
  assert.deepEqual(await creation, { state: 'unknown', pendingDisconnect: true })
  await assert.rejects(closing, /未能撤销/)
  assert.equal(service.pending(), true)
  host.status = 'revoked'
  await service.shutdown()
  assert.equal(revoked.length, 2)
  assert.equal(service.pending(), false)
  assert.equal((await service.create(form)).state, 'unavailable')
})

test('Note shutdown aborts preflight before pairing and offline catalog fails closed', async () => {
  const { service, created } = fixture()
  const creation = service.create(form)
  await service.shutdown()
  assert.equal((await creation).state, 'unavailable')
  assert.deepEqual(created, [])
  const offline = createNoteCreation(() => { throw Error('private error') })
  assert.deepEqual(await offline.options(), { agents: [], defaultAgent: '', pendingDisconnect: false })
  assert.deepEqual(await offline.create(form), { state: 'unavailable', pendingDisconnect: false })
})
