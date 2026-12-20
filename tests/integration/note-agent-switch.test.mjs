import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { noteTurn } from '../../backend/src/note/agent-orca.mjs'

const id = 'existing-note-chat'
const codex = { agent: 'codex', model: 'demo', effort: 'low' }
const claude = { agent: 'claude', model: 'example', effort: 'high' }
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const entry = (role, text) => ({ kind: 'message', role, text })
const fields = ({ agent, ...options }) => ({ agent, options })

// An existing side chat with one completed exchange. There is no mock for
// creating a chat, changing Bot defaults, or submitting a second agent.send.
function fixture({ unsupported, lost, approval } = {}) {
  const bot = { hostId: 'local', id: 'note-bot', name: '小记', agent: codex.agent,
    launch: { model: codex.model, options: { effort: codex.effort } } }
  const agents = [codex, claude]
  const conversation = {
    botId: bot.id, agent: bot.agent, selection: { ...codex },
    chat: { id, lastTurn: digest(['之前的问题', '之前的答案']) },
  }
  const entries = [entry('user', '之前的问题'), entry('assistant', '之前的答案')]
  const calls = [], sends = [], events = [], answers = []
  const prompt = Promise.withResolvers()
  let selected = fields(codex)
  let page = { sessionId: id, epoch: 'epoch', fence: 4, items: [], submissions: [] }
  let waiting
  const handlers = {
    'bots.list': () => ({ botsEnabled: true, bots: [bot] }),
    'bots.agentChoices': () => ({ newChatAgents: agents.map(({ agent }) => ({ agent })) }),
    'preflight.installedAgents': () => ({ agents: agents.map(row => row.agent) }),
    'settings.getAgentLaunch': () => ({ settings: {} }),
    'bots.chats': ({ botId }) => {
      assert.equal(botId, bot.id)
      return { bot: bot.name, chats: [{ id, home: false, closed: false }] }
    },
    'status.get': () => ({ capabilities: unsupported ? [] : ['agent-session.switch-provider.v2'] }),
    'agent.read': () => ({ orcaSessionId: id, agent: selected.agent, entries: entries.slice() }),
    'agentSession.options': () => ({ current: selected.options }),
    'agentSession.history': () => ({ ok: true, page: waiting ?? page }),
    'agentSession.send': ({ envelope, body, targetSelection }) => {
      assert.equal(envelope.sessionId, id)
      assert.equal(envelope.expectedRuntimeFence, page.fence)
      selected = targetSelection
      const text = body.blocks[0].text
      sends.push({ text, targetSelection })
      const reply = '答复 ' + sends.length
      entries.push(entry('user', text), entry('assistant', reply))
      const { clientOperationId: clientMessageId } = envelope
      const turnScope = { kind: 'turn', turnItemId: 'turn-' + clientMessageId }
      const userItemId = 'orca:' + clientMessageId
      const turn = { userItemId, turnId: clientMessageId, state: 'completed', outcome: 'success' }
      const items = [
        { itemId: userItemId, sequence: 1, turnScope, body },
        { itemId: 'reply', sequence: 2, turnScope, body: {
          kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: reply }],
        } },
      ]
      page = {
        ...page, fence: page.fence + 1, items, latestTurn: { itemId: turnScope.turnItemId, turn },
        submissions: [{ clientMessageId, targetSelection, dispatchState: 'accepted', payloadFingerprint: digest({ body }) }],
      }
      if (approval) {
        waiting = structuredClone(page)
        waiting.latestTurn.turn.state = 'running'
        delete waiting.latestTurn.turn.outcome
        waiting.actionablePromptIds = ['approval']
        waiting.items[1].body.blocks[0].text = '正在总结'
        waiting.items.push({ itemId: 'approval', sequence: 3, revision: 1, turnScope,
          body: { kind: 'approval', resolution: { state: 'pending' }, title: '读取笔记',
            options: [{ id: 'allow', label: '允许一次', intent: 'allow_once' }] } })
      }
      if (lost && sends.length === 1) throw Error('acknowledgement lost after dispatch')
      return { ok: true, value: { clientMessageId } }
    },
    'agentSession.respondToApproval': input => {
      answers.push(input)
      waiting = undefined
      return { ok: true, value: { itemId: input.itemId, revision: 2,
        resolution: { state: 'resolved', selectedOptionId: input.optionId } } }
    },
  }
  const transport = {
    creationOptions: async () => ({ agents: agents.map(({ agent, model, effort }) => ({
      id: agent, models: [{ id: model, label: model, efforts: [{ id: effort, label: effort }] }],
    })) }),
    optionEnvelope(sessionId, expectedRuntimeFence, payload) {
      return { sessionId, expectedRuntimeFence, clientOperationId: 'msg-' + sends.length,
        payloadFingerprint: digest(payload) }
    },
    async call(method, params) {
      calls.push(method)
      return handlers[method](params)
    },
  }
  const job = {
    signal: AbortSignal.timeout(4500),
    send(event) {
      events.push(event)
      if (event.type === 'prompt' && event.prompt) prompt.resolve(event.prompt)
    },
  }
  function run(text, selection, live = false) {
    Object.assign(job, { selection, live })
    return noteTurn(transport, import.meta.dirname, conversation, '小记\n\n' + text, job)
  }
  return { run, conversation, calls, sends, events, answers, prompt: prompt.promise, job,
    loseHistory() { page.submissions = [] } }
}

test('小记 switches Harness and follows Bot defaults again on the same side chat', async () => {
  const f = fixture()
  assert.equal(await f.run('总结', claude), '答复 1')
  assert.deepEqual(f.conversation.selection, claude)
  assert.equal(await f.run('继续'), '答复 2')
  assert.deepEqual(f.conversation.selection, codex)
  assert.deepEqual(f.sends.map(s => s.targetSelection), [fields(claude), fields(codex)])
  assert.equal(f.conversation.chat.id, id)
  assert.equal(f.calls.some(call => ['agent.send', 'bots.update', 'bots.session.start'].includes(call)), false)
  assert.ok(!f.events.some(event => event.type === 'delta'))
})

test('小记 refuses an unsupported same-chat switch without dispatching to another model', async () => {
  const f = fixture({ unsupported: true })
  await assert.rejects(f.run('总结', claude), /unsupported/)
  assert.ok(!f.calls.some(call => ['agentSession.send', 'agent.send', 'bots.session.start'].includes(call)))
  assert.equal(f.conversation.chat.id, id)
})

test('小记 reconciles a lost switch receipt without replaying the previous prompt', async () => {
  const f = fixture({ lost: true })
  await assert.rejects(f.run('总结', claude), /send/)
  assert.match(f.conversation.chat.requestId, /^switch:/)
  assert.equal(await f.run('继续'), '答复 2')
  assert.deepEqual(f.sends.map(s => s.text), ['小记\n\n总结', '小记\n\n继续'])
  assert.equal(f.conversation.chat.requestId, undefined)
  assert.equal(f.calls.filter(call => call === 'agentSession.send').length, 2)
})

test('小记 holds a later request if the journal cannot verify an interrupted switch', async () => {
  const f = fixture({ lost: true })
  await assert.rejects(f.run('总结', claude), /send/)
  const pending = structuredClone(f.conversation.chat)
  f.loseHistory()
  await assert.rejects(f.run('继续'), /context|pending/)
  assert.deepEqual(f.conversation.chat, pending)
  assert.equal(f.sends.length, 1)
  assert.equal(f.calls.includes('agent.send'), false)
})

test('小记 streams progress and approves on the new Harness fence', async () => {
  const f = fixture({ approval: true })
  const result = f.run('总结', claude, true)
  const card = await Promise.race([f.prompt, result.then(() => assert.fail('Missing approval'))])
  assert.equal(card.kind, 'approval')
  assert.equal(f.answers.length, 0)
  assert.equal(await f.job.answer({ promptId: card.id, optionId: 'o1' }), 'accepted')
  assert.equal(await result, '答复 1')
  assert.equal(f.answers[0].envelope.expectedRuntimeFence, 5)
  assert.equal(f.answers[0].optionId, 'allow')
  assert.equal(f.sends.length, 1)
  assert.ok(f.events.some(event => event.type === 'delta' && event.text === '正在总结'))
})
