import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { switchHarness, recoverSwitch } from '../../backend/src/orca/orca-switch.cjs'
import { writer } from '../../backend/src/write/orca-writer.cjs'
import { TurnControl } from '../../backend/src/orca/orca-steer.cjs'
import { PromptCards } from '../../backend/src/orca/orca-prompts.cjs'
import { projectHandlers } from './orca-workspace.cjs'

const id = 'project-branch'
const prompt = 'Edit this paper.\n\nPrivate text'
const operation = '1700000000000-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const selection = { agent: 'claude', model: 'example', effort: 'medium' }
const hash = s => createHash('sha256').update(s).digest('hex')
const message = (role, text) => ({ kind: 'message', role, blocks: [{ type: 'text', text }] })
const body = message('user', prompt)
const payloadFingerprint = hash(JSON.stringify({ body }))

function fixture() {
  const before = { sessionId: id, epoch: 'private-epoch', fence: 3, items: [], submissions: [] }
  const turnScope = { kind: 'turn', turnItemId: 'turn-row' }
  const userItemId = 'orca:' + operation
  const page = {
    ...before, fence: 5,
    items: [
      { itemId: userItemId, sequence: 1, turnScope, body },
      { itemId: 'reply', sequence: 2, turnScope, body: message('assistant', 'Written') },
    ],
    submissions: [{ clientMessageId: operation, dispatchState: 'accepted', payloadFingerprint }],
    latestTurn: { itemId: 'turn-row', turn: { state: 'completed', outcome: 'success', userItemId, turnId: 'T' } },
  }
  const calls = [], records = [], deltas = []
  const controller = new AbortController()
  const input = {
    id, prompt, selection, signal: controller.signal, checkpoint: value => records.push(value),
    emit: delta => deltas.push(delta), previous: { id, lastTurn: 'prior-turn' },
  }
  let sent = false
  const transport = {
    capabilities: ['agent-session.switch-provider.v2'],
    optionEnvelope(sessionId, expectedRuntimeFence, fields, method) {
      const clientOperationId = method === 'agentSession.send' && fields.targetSelection ? operation : 'other'
      return { sessionId, expectedRuntimeFence, clientOperationId, payloadFingerprint: hash(JSON.stringify(fields)) }
    },
    async call(method, params) {
      calls.push([method, params])
      switch (method) {
        case 'status.get': return { capabilities: this.capabilities }
        case 'agentSession.history':
          assert.deepEqual(params, { sessionId: id, direction: 'tail', limit: 200 })
          return { ok: true, page: !sent ? before : this.read?.() ?? page }
        case 'agentSession.send':
          sent = true
          return this.send?.() ?? { ok: true, value: { clientMessageId: operation, submission: page.submissions[0] } }
        case 'agentSession.cancel': return { ok: true }
        default: assert.fail('unexpected method ' + method)
      }
    },
  }
  return { before, page, input, transport, calls, records, controller, deltas }
}

test('switches the harness on this branch with explicit options, without changing Bot or permissions', async () => {
  const { input, transport, calls, records } = fixture()
  input.selection = { ...selection, permissionMode: 'full-access' }
  assert.deepEqual(await switchHarness(transport, input), { text: 'Written' })
  assert.deepEqual(calls.map(([method]) => method),
    ['status.get', 'agentSession.history', 'agentSession.send', 'agentSession.history'])
  const fields = { body, targetSelection: { agent: 'claude', options: { model: 'example', effort: 'medium' } } }
  assert.deepEqual(calls[2][1], { ...fields, envelope: transport.optionEnvelope(id, 3, fields, 'agentSession.send') })
  assert.equal(records.length, 1)
  assert.deepEqual(records[0], {
    ...input.previous, requestId: 'switch:' + operation + ':' + hash(JSON.stringify([id, 'private-epoch'])),
    promptHash: hash(prompt),
  })
  assert.ok(records[0].requestId.length <= 256)
  assert.deepEqual(await recoverSwitch(transport, records[0], prompt), { text: 'Written' })
  assert.deepEqual(calls.slice(4).map(([method]) => method), ['agentSession.history'])
})

test('writer switches an existing 小编 branch once and cross-checks its transcript and settings', async () => {
  const { input, transport, records, calls } = fixture()
  const agents = ['codex', 'claude']
  const bot = { name: '小编', id: 'bot', hostId: 'local', agent: 'codex', launch: { model: 'old' } }
  const entries = [
    { kind: 'message', role: 'user', text: 'draft' },
    { kind: 'message', role: 'assistant', text: 'ready' },
  ]
  const paperChat = { id, lastTurn: hash(JSON.stringify(['draft', 'ready'])) }
  const { 'status.get': _, ...project } = projectHandlers(id)
  const handlers = {
    ...project,
    'bots.list': () => ({ botsEnabled: true, bots: [bot] }),
    'bots.agentChoices': () => ({ newChatAgents: agents.map(agent => ({ agent })) }),
    'preflight.installedAgents': () => ({ agents }),
    'settings.getAgentLaunch': () => ({ settings: {} }),
    'agent.read': () => ({ orcaSessionId: id, entries, agent: entries.length === 2 ? 'codex' : 'claude' }),
    'agentSession.options': () => ({ current: { model: 'example', effort: 'medium' } }),
  }
  const call = transport.call.bind(transport)
  transport.call = async (method, params) => handlers[method]?.() ?? call(method, params)
  transport.creationOptions = async () => ({ agents: agents.map(id => ({
    id, models: [{ id: 'example', efforts: [{ id: 'medium' }] }],
  })) })
  transport.send = () => {
    entries.push({ kind: 'message', role: 'user', text: prompt },
      { kind: 'message', role: 'assistant', text: 'Written' })
  }
  const [instruction, text] = prompt.split('\n\n')
  const result = await writer(transport, {
    op: 'write', name: bot.name, botId: bot.id, agent: 'codex', model: 'old',
    selection, paperChat, instruction, text, cwd:process.cwd(),
  }, undefined, input.checkpoint)
  assert.equal(records[0].lastTurn, paperChat.lastTurn)
  assert.deepEqual(result.paperChat, { id, lastTurn: hash(JSON.stringify([prompt, 'Written'])) })
  assert.deepEqual(calls.map(([method]) => method),
    ['status.get', 'agentSession.history', 'agentSession.send', 'agentSession.history'])
})

test('waits for a queued switch even if the new harness uses a different client message id', async () => {
  const { input, transport, page, before, calls } = fixture()
  input.selection = { agent: 'claude' }
  input.previous = null
  const queued = { messageId: operation, state: 'waiting' }
  transport.send = () => ({ ok: true, value: { clientMessageId: operation, queued } })
  let reads = 0
  transport.read = () => !reads++ ? { ...before, queuedMessages: [queued] } : page
  Object.assign(page.submissions[0], { clientMessageId: 'handoff', queuedMessageId: operation })
  page.items[0].itemId = page.latestTurn.turn.userItemId = 'orca:handoff'
  assert.deepEqual(await switchHarness(transport, input), { text: 'Written' })
  assert.deepEqual(calls[2][1].targetSelection, { agent: 'claude', options: {} })
  assert.equal(calls.filter(([method]) => method === 'agentSession.send').length, 1)
})

test('recovering a switched harness checks its journal and transcript without starting a new turn', async () => {
  const {input,transport,page,records,calls} = fixture()
  input.previous = null
  await switchHarness(transport,input)
  const call = transport.call.bind(transport)
  const project = projectHandlers(id)
  const handlers = {
    'bots.list': {bots:[{id:'writer',name:'小编',hostId:'local'}]},
    'agent.read': {orcaSessionId:id,agent:selection.agent,entries:[
      {kind:'message',role:'user',text:prompt},{kind:'message',role:'assistant',text:'Written'},
    ]},
    'agentSession.options': {current:selection},
  }
  transport.call = async (method,params) => handlers[method] ?? project[method]?.(params) ?? call(method,params)
  const recover = () => writer(transport,{op:'recover',botId:'writer',paperChat:records[0],selection,cwd:process.cwd()})
  assert.equal((await recover()).text,'Written')
  page.epoch = 'replacement'
  await assert.rejects(recover(),/context/)
  assert.equal(calls.filter(([m])=>m==='agentSession.send').length,1)
})

test('unsupported host and busy sessions refuse before any mutation', async () => {
  for (const mode of ['old', 'active', 'approval', 'queue']) {
    const { input, transport, before, calls, records } = fixture()
    if (mode === 'old') transport.capabilities = []
    if (mode === 'active') before.working = true
    if (mode === 'approval') before.actionablePromptIds = ['a']
    if (mode === 'queue') before.queuedMessages = [{ state: 'waiting' }]
    await assert.rejects(switchHarness(transport, input), mode === 'old' ? /unsupported/ : /pending/)
    assert.equal(calls.some(([method]) => method === 'agentSession.send'), false)
    assert.equal(records.length, 0)
  }
})

test('refusal does not advance history, lost acknowledgement keeps a recoverable checkpoint', async () => {
  for (const refused of [true, false]) {
    const { input, transport, calls, records } = fixture()
    transport.send = () => {
      if (refused) return { ok: false, refusal: { code: 'agent_session_operation_invalid' } }
      throw Error('connection lost')
    }
    await assert.rejects(switchHarness(transport, input), {message:refused ? 'agent_failure' : 'send'})
    assert.equal(records.length, refused ? 0 : 1)
    if (!refused) assert.deepEqual(await recoverSwitch(transport, records[0], prompt), { text: 'Written' })
    assert.equal(calls.filter(([method]) => method === 'agentSession.send').length, 1)
  }
})

test('requires a completed, successful, independent and unshortened matching answer', async () => {
  for (const change of [
    p => { p.epoch = 'reset' },
    p => { p.latestTurn.turn.outcome = undefined },
    p => { p.latestTurn.turn.state = 'unverifiable' },
    p => { p.latestTurn.turn.steered = true },
    p => { p.submissions[0].payloadFingerprint = 'another message' },
    p => { p.submissions[0].dispatchState = 'unknown' },
    p => { p.submissions[0].answeredInTurn = { turnItemId: 'turn-row', via: 'steer' } },
    p => { p.submissions.push({ clientMessageId: 'other', answeredInTurn: { turnItemId: 'turn-row' } }) },
    p => { p.items[1].shortened = true },
    p => { p.items[1].turnScope = { kind: 'turn', turnItemId: 'other' } },
    p => { p.items[0].body = message('user', 'other') },
    p => { p.items[1].body = { kind: 'tool-call' } },
  ]) {
    const { input, transport, page, records } = fixture()
    change(page)
    await assert.rejects(switchHarness(transport, input), /context|turn|reply|pending/)
    await assert.rejects(recoverSwitch(transport, records[0], prompt), /context|turn|reply|pending/)
  }
})

test('a mismatched reported Harness or model blocks the result', async () => {
  for (const targetSelection of [
    { agent: 'codex' },
    { agent: 'claude', options: { model: 'different', effort: 'medium' } },
  ]) {
    const { input, transport, page } = fixture()
    page.submissions[0].targetSelection = targetSelection
    await assert.rejects(switchHarness(transport, input), /context/)
  }
})

test('ordinary mode emits only the verified answer even when a switch exposes progress', async () => {
  const { input, transport, page, deltas } = fixture()
  let reads = 0
  const preview = structuredClone(page)
  preview.latestTurn.turn.state = 'running'
  preview.items[1].body = message('assistant', 'Writ')
  transport.read = () => reads++ < 2 ? preview : page
  assert.deepEqual(await switchHarness(transport, input), { text: 'Written' })
  assert.deepEqual(deltas, [])
})

test('a provider switch can answer its own prompt on the new fence without enabling Steer',async()=>{
  const {input,transport,controller,calls,page} = fixture()
  const original = transport.call.bind(transport)
  const project = projectHandlers(id)
  const running = structuredClone(page)
  running.latestTurn.turn.state = 'running'
  running.actionablePromptIds = ['native-item']
  running.items[1] = {...running.items[1],itemId:'native-item',revision:4,body:{
    kind:'question',question:'是否继续？',options:[{id:'native-yes',label:'继续'}],resolution:{state:'pending'},
  }}
  let answer, prompt
  transport.read = ()=>answer ? page : running
  transport.call = async(method,params)=>{
    if (['repo.list','worktree.show','session.tabs.list'].includes(method)) return project[method](params)
    if (method !== 'agentSession.respondToQuestion') return original(method,params)
    answer = params
    return {ok:true,value:{itemId:params.itemId,revision:5,resolution:{state:'resolved',answers:params.answers}}}
  }
  const ready = Promise.withResolvers()
  const control = new TurnControl(transport,controller.signal,frame=>{
    if (frame.prompt) { prompt = frame.prompt;ready.resolve() }
  },()=>{})
  control.prompts = new PromptCards(transport,process.cwd(),id,controller.signal,control.emit)
  const task = switchHarness(transport,{...input,control,blocked:control.blocked})
  await ready.promise
  assert.equal(answer,undefined)
  assert.equal(prompt.kind,'question')
  control.command({id:1,promptId:prompt.id,answers:[{questionId:'q1',optionIds:['o1']}]})
  await control.promptInflight
  assert.equal(answer.envelope.expectedRuntimeFence,running.fence)
  assert.deepEqual(answer.answers,[{questionId:'q1',optionIds:['native-yes']}])
  assert.deepEqual(await task,{text:'Written'})
  assert.equal(calls.filter(([m])=>m==='agentSession.send').length,1)
  assert.ok(!calls.some(([m])=>m==='agent.send'))
})

test('only recovers a verified failure or cancellation, never a partial result or shared turn', async () => {
  const { input, transport, page, records } = fixture()
  page.latestTurn.turn.outcome = 'cancellation'
  await assert.rejects(switchHarness(transport, input), /turn/)
  page.items.pop()
  assert.deepEqual(await recoverSwitch(transport, records[0], prompt), { text: '', interrupted: true })
  page.latestTurn.turn.outcome = 'failure'
  assert.deepEqual(await recoverSwitch(transport, records[0], prompt), { text: '', interrupted: true })
  await assert.rejects(recoverSwitch(transport, records[0], 'other'), /context/)
  page.submissions.push({ clientMessageId: 'other', answeredInTurn: { turnItemId: 'turn-row' } })
  await assert.rejects(recoverSwitch(transport, records[0], prompt), /turn/)
})

test('a stop only cancels the verified running turn with its current fence', async () => {
  for (const own of [true, false]) {
    const { input, transport, page, controller, calls, records } = fixture()
    page.latestTurn.turn.state = 'running'
    if (!own) page.latestTurn.turn.userItemId = 'another-user'
    transport.send = () => { controller.abort() }
    await assert.rejects(switchHarness(transport, input), /pending/)
    const cancelled = calls.filter(([method]) => method === 'agentSession.cancel')
    assert.equal(cancelled.length, own ? 1 : 0)
    if (own) {
      const { turnId, envelope } = cancelled[0][1]
      assert.equal(turnId, 'T')
      assert.equal(envelope.expectedRuntimeFence, 5)
    }
    await assert.rejects(recoverSwitch(transport, records[0], prompt), /pending/)
  }
})

test('live output is provisional, stream loss falls back to history without resending', async () => {
  for (const disconnect of [false, true]) {
    const { input, transport, page, deltas, calls } = fixture()
    input.live = { local: true }
    let ended = false
    transport.subscribe = (live, sessionId, accept, signal) => {
      assert.equal(live, input.live)
      assert.equal(sessionId, id)
      const preview = structuredClone(page)
      preview.latestTurn.turn.state = 'running'
      preview.items[1].body = message('assistant', 'Writ')
      accept({ type: 'snapshot', sessionId, page: preview })
      if (disconnect) throw Error('lost')
      return new Promise(resolve => signal.addEventListener('abort', () => { ended = true; resolve() }))
    }
    const result = await switchHarness(transport, input)
    assert.deepEqual(deltas, ['Writ'])
    assert.equal(result.text, 'Written')
    assert.equal(!!result.liveFailed, disconnect)
    assert.equal(ended, !disconnect)
    assert.equal(calls.filter(([method]) => method === 'agentSession.send').length, 1)
  }
})
