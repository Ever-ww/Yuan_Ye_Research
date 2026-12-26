import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { run } from '../../backend/src/read/orca-bot.cjs'
import { historyFaults, shortenFirstTool } from '../integration/shortened-tool.mjs'

const id = 'paper-chat'
const bot = { name: '小释', id: 'explain', hostId: 'local', agent: 'codex', launch: { model: 'm' } }
const ask = { op: 'ask', paperChat: null, botId: bot.id, agent: bot.agent, model: 'm',
  instruction: '解释选段。', text: '第 1 页的问题' }
const user = text => ({ kind: 'message', role: 'user', text })
const assistant = text => ({ kind: 'message', role: 'assistant', text })
const hash = text => createHash('sha256').update(text).digest('hex')
const prompt = ask.instruction + '\n\n' + ask.text
const saved = { id, requestId: 'r1', promptHash: hash(prompt) }

function fixture(fault, pending = false) {
  const calls = []
  const entries = pending ? [user(prompt), assistant('回答 1')] : []
  const handlers = {
    'preflight.installedAgents': () => ({ agents: [bot.agent] }),
    'bots.list': () => ({ botsEnabled: true, bots: [bot] }),
    'settings.getAgentLaunch': () => ({ settings: {} }),
    'bots.agentChoices': () => ({ newChatAgents: [{ agent: bot.agent }] }),
    'bots.session.start': () => ({ sessionId: id }),
    'agentSession.options': () => ({ current: { model: 'm', effort: 'high' } }),
    'agent.send': ({ id: destination, text }) => {
      assert.equal(destination, id)
      const n = entries.length / 2 + 1
      entries.push(user(text), assistant('回答 ' + n))
      return { status: 'accepted', receipt: { orcaSessionId: id, requestId: 'r' + n } }
    },
    'agent.wait': ({ requestId }) => ({ status: 'done', outcome: 'success', turn: 'own', requestId, orcaSessionId: id }),
    'agent.read': () => ({ entries }),
  }
  shortenFirstTool(handlers, fault)
  const transport = { async call(method, params) {
    calls.push(method)
    assert.ok(Object.hasOwn(handlers, method), method)
    return handlers[method](params)
  } }
  return { transport, handlers, entries, calls, count: method => calls.filter(m => m === method).length }
}

test('小释首轮只有工具被截短，跨页续问沿用论文支线，绝不把中间记录当作答案', async () => {
  const f = fixture()
  const first = await run(f.transport, ask)
  assert.equal(first.text, '回答 1')
  const next = await run(f.transport, { ...ask, paperChat: first.paperChat, text: '第 8 页的问题' })
  assert.equal(next.text, '回答 2')
  assert.equal(next.paperChat.id, first.paperChat.id)
  assert.equal(f.count('bots.session.start'), 1)
  assert.equal(f.count('agent.send'), 2)
  assert.equal(f.count('agentSession.history'), 3)
})

test('v0.1.9 留下首轮待核对记录时，续问自动核对原回执，只发送新问题', async () => {
  const f = fixture(null, true)
  const checkpoints = []
  const next = await run(f.transport, { ...ask, paperChat: saved, text: '第 2 页的问题' },
    undefined, value => checkpoints.push(value))
  assert.equal(checkpoints[0].lastTurn, hash(JSON.stringify([prompt, '回答 1'])))
  assert.equal(next.text, '回答 2')
  assert.equal(f.count('bots.session.start'), 0)
  assert.equal(f.count('agent.send'), 1)
  assert.equal(f.count('agent.wait'), 2)
  assert.match(f.entries[2].text, /第 2 页的问题/)
})

test('结构化聊天与根会话编号不同时，首轮及后续追问始终回查原结构化聊天', async () => {
  const f = fixture()
  const send = f.handlers['agent.send'], read = f.handlers['agent.read'], history = f.handlers['agentSession.history']
  const sessions = []
  f.handlers['agent.send'] = params => {
    const result = send(params)
    if (result.receipt.requestId === 'r1') result.receipt.chat = { sessionId: 'child' }
    return result
  }
  f.handlers['agent.read'] = params => {
    assert.equal(params.id, id)
    const result = read(params)
    delete result.source
    return result
  }
  f.handlers['agentSession.history'] = params => {
    sessions.push(params.sessionId)
    assert.equal(params.sessionId, 'child')
    const result = history(params)
    result.page.sessionId = 'child'
    return result
  }
  const answer = await run(f.transport, ask)
  assert.equal(answer.text, '回答 1')
  assert.equal(answer.paperChat.id, id)
  const follow = await run(f.transport, { ...ask, paperChat: structuredClone(answer.paperChat), text: '第 2 页的问题' })
  assert.equal(follow.text, '回答 2')
  assert.equal(follow.paperChat.id, id)
  assert.equal(follow.paperChat.chatSessionId, 'child')
  assert.deepEqual(sessions, ['child', 'child', 'child'])
  assert.equal(f.count('agent.send'), 2)
  assert.equal(f.count('bots.session.start'), 1)
})

test('原工具记录被截短，后续提问仍核对上一轮，历史被改写时不发新消息', async () => {
  const f = fixture()
  const first = await run(f.transport, ask)
  f.entries[1] = assistant('后来编辑的内容')
  await assert.rejects(run(f.transport, { ...ask, paperChat: first.paperChat, text: '下一页' }), /context/)
  assert.equal(f.count('agent.send'), 1)
  assert.equal(f.count('bots.session.start'), 1)
})

test('小释只读取回绑定原提问与原回执，失败不重发、不新开会话', async () => {
  for (const fault of [...historyFaults, 'wrong-text', 'no-receipt', 'interrupted', 'wrong-receipt',
    'pending', 'short-prompt', 'no-journal', 'different-answer', 'hidden-turn']) {
    const f = fixture(fault, true)
    const input = { ...ask, op: 'recover-ask', paperChat: saved }
    if (fault === 'wrong-text') input.text = '不同选段'
    if (fault === 'no-receipt') input.paperChat = null
    if (fault === 'short-prompt') f.entries[0].shortened = true
    if (fault === 'interrupted') f.handlers['agent.wait'] = () => ({
      status: 'done', outcome: 'cancellation', turn: 'own', requestId: 'r1', orcaSessionId: id,
    })
    if (fault === 'wrong-receipt') f.handlers['agent.wait'] = () => ({
      status: 'done', outcome: 'success', turn: 'own', requestId: 'another', orcaSessionId: id,
    })
    if (fault === 'no-journal') f.handlers['agentSession.history'] = () => ({ ok: false })
    const journal = f.handlers['agentSession.history']
    f.handlers['agentSession.history'] = params => {
      const result = journal(params)
      if (fault === 'pending') result.page.actionablePromptIds = ['approval']
      if (fault === 'different-answer') result.page.items.at(-1).body.blocks[0].text = '其他回答'
      if (fault === 'hidden-turn') result.page.items.unshift({ itemId: 'older',
        body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: '更早的提问' }] } })
      return result
    }
    const recovery = run(f.transport, input)
    if (fault) await assert.rejects(recovery, /context|pending|reply/, fault)
    else assert.deepEqual(await recovery, {
      text: '回答 1', paperChat: { id, lastTurn: hash(JSON.stringify([prompt, '回答 1'])) },
    })
    assert.equal(f.count('agent.send'), 0)
    assert.equal(f.count('bots.session.start'), 0)
    assert.equal(f.count('agentSession.setOption'), 0)
  }
})

test('小译和小技纯文字模式不得通过历史折叠绕过工具限制', async () => {
  const { submit } = await import('../../backend/src/orca/bot.cjs')
  const f = fixture()
  await assert.rejects(submit(f.transport, id, ask, { prepareTextSession: async () => {} }), /reply/)
  assert.equal(f.count('agentSession.history'), 0)
})
