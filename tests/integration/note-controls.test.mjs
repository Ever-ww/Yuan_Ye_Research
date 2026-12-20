import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createNoteAgent } from '../../backend/src/note/agent.mjs'

test('小记 HTTP 创建要求同源确认，创建与对话互斥，临时设备只能按原登记撤销', async t => {
  let sessions = 0, attempts = 0, revocations = 0
  const submitted = Promise.withResolvers(), decision = Promise.withResolvers()
  const agent = createNoteAgent({
    data: import.meta.dirname,
    getTransport: async () => {
      sessions++
      return {
        async call(method, args) {
          if (method === 'bots.list') return { botsEnabled: true, bots: [] }
          if (method === 'pairing.revokeDevice') {
            revocations++
            assert.deepEqual(args, { deviceId: 'one-time' })
            return { status: 'revoked' }
          }
          throw Error('Unexpected call ' + method)
        },
        creationOptions: () => ({
          defaultAgent: 'codex', agents: [{ id: 'codex', models: [], permissions: ['ask'] }],
        }),
        createBot(body) {
          attempts++
          submitted.resolve(body)
          return decision.promise
        },
      }
    },
  })
  const server = createServer((req, res) => agent(req, res, () => res.writeHead(404).end()))
  t.after(async () => {
    decision.resolve({ state: 'unavailable' })
    server.closeAllConnections()
    server.close()
    await agent.shutdown()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const base = origin + '/api/note/agent/'
  const post = (path, body, headers = {}) => fetch(base + path, {
    method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-yy-action': '1', ...headers },
    body: JSON.stringify(body),
  })
  const form = { confirm: true, purpose: '研究笔记助手' }
  assert.equal((await fetch(base + 'catalog', { headers: { origin: 'https://other.invalid' } })).status, 403)
  assert.equal((await post('create', form, { 'x-yy-action': '0' })).status, 403)
  assert.equal((await post('create', { ...form, confirm: false })).status, 400)
  assert.equal((await post('options', { name: '其他' })).status, 400)
  assert.equal(sessions, 0)
  const catalog = await (await fetch(base + 'catalog')).json()
  assert.ok(!('workspace' in catalog) && !('botWorkspace' in catalog))
  assert.equal(catalog.state, 'missing')
  assert.ok(catalog.purpose.includes('小记'))
  assert.equal((await (await post('options', {})).json()).defaultAgent, 'codex')
  const creation = post('create', form)
  assert.equal((await submitted.promise).name, '小记')
  assert.equal(agent.busy(), true)
  assert.equal((await post('create', form)).status, 409)
  assert.equal((await post('send', { action: 'chat', instruction: '测试' })).status, 409)
  decision.resolve({ state: 'created', pendingDisconnect: {
    endpoint: 'ws://127.0.0.1:6768', pairedDeviceId: 'one-time',
  } })
  assert.deepEqual(await (await creation).json(), { state: 'created', pendingDisconnect: true })
  assert.equal(agent.busy(), true)
  assert.equal((await post('create/disconnect', { confirm: true, pairedDeviceId: 'other' })).status, 400)
  assert.equal(revocations, 0)
  assert.deepEqual(await (await post('create/disconnect', { confirm: true })).json(), { pendingDisconnect: false })
  assert.equal(revocations, 1)
  assert.equal(attempts, 1)
  assert.equal(agent.busy(), false)
})
