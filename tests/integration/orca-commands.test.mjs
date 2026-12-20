import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { sessionCommands } from '../../backend/src/orca/orca-commands.cjs'
import { confirmChat } from '../../backend/src/orca/bot.cjs'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const id = 'project-chat'
const operationId = '1700000000000-command'
const chat = { id, lastTurn: hash(['上一轮', '已完成']) }

function fixture() {
  const calls = [], records = []
  const entries = [{ kind: 'message', role: 'user', text: '上一轮' }, { kind: 'message', role: 'assistant', text: '已完成' }]
  const before = { sessionId: id, fence: 4, epoch: 'test-epoch', items: [], submissions: [],
    latestTurn: { itemId: 'old-turn', turn: { state: 'completed', outcome: 'success' } } }
  const page = { ...before, items: [], submissions: [] }
  const options = { current: { interactionMode: 'default' }, conversationCommands: ['compact'], compactInstructions: true }
  const handlers = {
    'agent.read': () => ({ orcaSessionId: id, agent: 'codex', entries: entries.slice() }),
    'agentSession.options': () => options,
    'agentSession.history': () => ({ ok: true, page: records.length || page.items.length ? page : before }),
    'agentSession.setOption': ({ key, value }) => ({ ok: true, value: { options: { [key]: value } } }),
    'agentSession.commands': () => ({ commands: [
      { name: 'review', argumentHint: '[目标]', kind: 'command', description: '审阅当前修改' },
      { name: 'custom-skill', kind: 'skill', path: 'private/SKILL.md' },
      { name: 'disabled', kind: 'command', unavailableReason: 'offline' },
      { name: 'clear', kind: 'command' }, { name: 'bad/path', kind: 'command' },
    ] }),
    'agentSession.conversationCommand': ({ envelope, ...command }) => {
      const text = '/compact' + (command.instructions ? ' ' + command.instructions : '')
      const userItemId = 'orca:' + operationId
      entries.push({ kind: 'message', role: 'user', text })
      page.items.push({ itemId: userItemId, sequence: 3, body: { kind: 'message', role: 'user',
        blocks: [{ type: 'text', text }], command: { name: command.command, instructions: command.instructions } } })
      page.latestTurn = { itemId: 'command-turn', turn: {
        state: 'completed', outcome: 'success', userItemId, turnId: 'compact:' + operationId,
      } }
      page.submissions.push({ clientMessageId: operationId, payloadFingerprint: envelope.payloadFingerprint, dispatchState: 'accepted' })
      return { ok: true, value: { state: 'completed', command: 'compact' } }
    },
  }
  const transport = {
    optionEnvelope(sessionId, expectedRuntimeFence, fields, method) {
      return { sessionId, expectedRuntimeFence, clientOperationId: operationId, payloadFingerprint: hash([method, fields]) }
    },
    async call(method, params) {
      calls.push([method, params])
      return handlers[method](params)
    },
  }
  const run = (command, instructions) => sessionCommands(transport, chat, 'codex', command, instructions, record => records.push(record))
  return { call: transport.call, run, records, calls, options, entries, before, page, handlers, transport }
}

test('命令目录仅返回当前会话可用的动作和智能体命令，不带技能路径', async () => {
  const { run, handlers, options, transport } = fixture()
  const { commands } = await run()
  assert.deepEqual(commands.map(row => row.name), ['compact', 'plan', 'default', 'review'])
  assert.equal(commands.at(-1).description, '[目标] · 审阅当前修改')
  assert.ok(!JSON.stringify(commands).includes('private'))
  assert.deepEqual(await sessionCommands(transport, chat, 'claude'), { commands: [] })
  assert.deepEqual(await sessionCommands(transport, null, 'codex'), { commands: [] })
  handlers['agentSession.commands'] = async () => { throw Error('older host') }
  delete options.current.interactionMode
  assert.deepEqual((await run()).commands.map(row => row.name), ['compact'])
})

test('plan 与 default 只设置已核实会话的 interactionMode，不改 Bot 和历史', async () => {
  const { run, calls, records } = fixture()
  for (const value of ['plan', 'default']) {
    assert.deepEqual(await run(value), { ok: true })
    const [method, { envelope, ...fields }] = calls.at(-1)
    assert.equal(method, 'agentSession.setOption')
    assert.deepEqual(fields, { key: 'interactionMode', value })
    assert.equal(envelope.sessionId, id)
    assert.equal(envelope.expectedRuntimeFence, 4)
    assert.equal(envelope.payloadFingerprint, hash([method, fields]))
  }
  assert.deepEqual(records, [])
})

test('命令禁用、用户切换对话、传入多余参数或任务忙碌时不发起修改', async () => {
  const { run, options, calls, before, entries, transport } = fixture()
  await assert.rejects(run('plan', '附带文本'), /command_unavailable/)
  await assert.rejects(run('other'), /command_unavailable/)
  options.compactInstructions = false
  await assert.rejects(run('compact', '重点'), /command_unavailable/)
  await assert.rejects(sessionCommands(transport, { ...chat, requestId: 'pending' }, 'codex', 'plan'), /no_session/)
  before.working = true
  await assert.rejects(run('default'), /pending/)
  before.working = false
  entries[1].text = '他人的新对话'
  await assert.rejects(run('compact'), /context/)
  assert.ok(!calls.some(([method]) => ['agentSession.setOption', 'agentSession.conversationCommand'].includes(method)))
})

test('compact 等待自己的压缩完成，按原生用户行更新上一轮，下一轮可继续', async () => {
  const { run, records, calls, call, page, handlers } = fixture()
  const snapshot = handlers['agentSession.history']
  let started = false
  handlers['agentSession.history'] = () => {
    if (!page.items.length || started) return snapshot()
    started = true
    const running = structuredClone(page)
    running.latestTurn.turn.state = 'running'
    delete running.latestTurn.turn.outcome
    assert.deepEqual(records, [])
    return { ok: true, page: running }
  }
  assert.deepEqual(await run('compact', '保留图注'), { ok: true })
  assert.ok(started)
  assert.equal(calls.filter(([method]) => method === 'agentSession.conversationCommand').length, 1)
  assert.deepEqual(records, [{ id, lastTurn: hash(['/compact 保留图注', '']) }])
  assert.equal((await confirmChat(call, records[0], true)).prompt, '/compact 保留图注')
})

test('旧版不添加 compact 行时保留原记录，未核实变更不会覆盖或重复发送', async () => {
  const changes = [
    ({ page }) => { page.epoch = 'new' },
    ({ page }) => { page.latestTurn.turn.steered = true },
    ({ page }) => { page.latestTurn.turn.turnId = 'compact:someone-else' },
    ({ page }) => { page.items[0].body.command = undefined },
    ({ page }) => { page.submissions[0].payloadFingerprint = 'other' },
    ({ entries }) => { entries.at(-1).text = '用户的下一条消息' },
    ({ entries }) => { entries[1].text = '上一轮已替换' },
    () => { throw Error('acknowledgement lost') },
  ]
  for (const change of changes) {
    const f = fixture()
    const submit = f.handlers['agentSession.conversationCommand']
    f.handlers['agentSession.conversationCommand'] = args => {
      const result = submit(args)
      change(f)
      return result
    }
    await assert.rejects(f.run('compact'), /command_unknown/)
    assert.deepEqual(f.records, [])
    assert.equal(f.calls.filter(([name]) => name === 'agentSession.conversationCommand').length, 1)
  }
  const legacy = fixture()
  legacy.handlers['agentSession.conversationCommand'] = () => ({ ok: true, value: { state: 'completed', command: 'compact' } })
  assert.deepEqual(await legacy.run('compact'), { ok: true })
  assert.deepEqual(legacy.records, [])
})
