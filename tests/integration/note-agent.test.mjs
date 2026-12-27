import assert from 'node:assert/strict'
import { once } from 'node:events'
import { link, mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createNoteAgent } from '../../backend/src/note/agent.mjs'
import { historyFaults, shortenFirstTool } from './shortened-tool.mjs'

const path = '论文/示例.md'
const guide = '# 笔记写作指南\n请使用本库专属规则 YY-VAULT-RULE-A17。\n'
const guideMarker = /YY-VAULT-RULE-A17/
const privateMarkers = /YY-VAULT-RULE-|YY-NESTED-RULE/
const agent = 'codex'
const bot = { id: 'private-bot', name: '小记', hostId: 'local', agent }
const models = [
  { id: 'demo', label: 'Demo', efforts: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }] },
  { id: 'advanced', label: 'Advanced', efforts: [{ id: 'high', label: 'High' }] },
]
const alternative = { id: 'claude', models: [
  { id: 'note-model', label: 'Note model', efforts: [{ id: 'high', label: 'High' }] },
  { id: 'alternate', label: 'Alternate', efforts: [{ id: 'low', label: 'Low' }] },
] }
const message = (role, text) => ({ kind: 'message', role, text })
const chat = instruction => ({ action: 'chat', instruction })
const events = async response => (await response.text()).trim().split('\n').map(line => JSON.parse(line))

async function fixture(t, options = {}) {
  const data = await realpath(await mkdtemp(join(tmpdir(), 'yy-note-')))
  await mkdir(join(data, '论文'))
  await writeFile(join(data, 'AGENTS.md'), guide)
  await writeFile(join(data, '论文', 'AGENTS.md'), '子目录规则 YY-NESTED-RULE')
  await writeFile(join(data, path), '正文仅供小记自行读取。')
  const launches = [], sends = [], calls = [], answers = [], changes = [], sentWith = []
  let connections = 0, id, rows, receipt, working, waits, current, harness
  const blockedOn = options.approval ? 'permission' : options.question ? 'question' : null
  const finish = Promise.withResolvers()
  const handlers = {
    'agentSession.commands': () => ({ commands: [{ name: 'review', kind: 'command', description: 'Review' }] }),
    'status.get': () => ({ capabilities: ['agent-session.attachments.v1'] }),
    'agentSessionAttachment.uploadStart': fields => {
      assert.equal(fields.sessionId, id)
      options.upload?.(fields)
      return { uploadId: 'note-picture' }
    },
    'agentSessionAttachment.uploadAppend': ({ contentBase64 }) => ({ receivedBytes: Buffer.byteLength(contentBase64, 'base64') }),
    'agentSessionAttachment.uploadCommit': () => ({
      path: join(data, 'agent-session-attachments', 'note-picture', 'example.png'), name: 'example.png', byteLength: options.size,
    }),
    'agentSession.send': ({ body }) => {
      const text = body.blocks[0].text + '\n[image]'
      sends.push({ text, body })
      rows.push(message('user', text), message('assistant', '收到图表'))
      return { ok: true, value: { clientMessageId: 'sent' } }
    },
    'bots.list': () => ({ botsEnabled: options.enabled ?? true, bots: options.bots ?? [bot] }),
    'preflight.installedAgents': () => ({ agents: options.installed ?? [agent] }),
    'settings.getAgentLaunch': () => ({ settings: options.settings ?? {} }),
    'bots.agentChoices': () => ({ defaultAgent: agent, newChatAgents: options.offered ?? [{ agent }] }),
    'bots.session.start': params => {
      launches.push(params)
      id = 'private-session-' + launches.length
      harness = options.actualAgent ?? params.agent ?? agent
      rows = []
      current = { ...options.initial ?? { model: 'demo', effort: 'low' } }
      return { sessionId: id }
    },
    'bots.chats': ({ botId }) => {
      assert.equal(botId, bot.id)
      return { bot: bot.name, chats: [{ id, home: false, closed: false, ...options.sideChat }] }
    },
    'agentSession.options': () => ({ current: { ...current } }),
    'agentSession.setOption': ({ envelope, key, value }) => {
      assert.deepEqual(envelope, { sessionId: id, method: 'agentSession.setOption', fence: 3 })
      changes.push({ key, value })
      if (options.refuse) return { ok: false }
      current[key] = value
      return { ok: true, value: { options: { ...current } } }
    },
    'agent.read': () => ({ agent: harness, orcaSessionId: id, entries: rows.slice(), state: working ? 'working' : 'idle' }),
    'agent.send': input => {
      sends.push(input)
      sentWith.push({ ...current })
      working = true
      waits = 0
      rows.push(message('user', input.text))
      receipt = { requestId: 'receipt-' + sends.length, orcaSessionId: id,
        chat: { sessionId: id, epoch: 'epoch', fence: 3, operationId: 'sent', fingerprint: 'proof' } }
      return { status: 'accepted', receipt }
    },
    'agentSession.history': ({ limit }) => {
      if (limit === 1) return { page: { sessionId: id, fence: 3 } }
      if (!sends.length) return { page: { sessionId: id, fence: 3, epoch: 'epoch', items: [], submissions: [] } }
      const turnScope = { kind: 'turn', turnItemId: 'turn' }
      const row = (role, text) => ({ itemId: role === 'user' ? 'orca:sent' : 'stream',
        sequence: role === 'user' ? 1 : 2, turnScope, body: { kind: 'message', role, blocks: [{ type: 'text', text }] } })
      const items = [row('user', sends.at(-1).text), row('assistant', working ? '检索中' : rows.at(-1).text)]
      if (sends.at(-1).body) items[0].body = sends.at(-1).body
      if (options.approval) items.push({ itemId: 'private-approval', sequence: 3, revision: 2, turnScope,
        body: { kind: 'approval', title: '写入索引', resolution: { state: 'pending' },
          options: [{ id: 'native-allow', label: '允许一次', intent: 'allow_once' }] } })
      if (options.question) items.push({ itemId: 'private-question', sequence: 3, revision: 1, turnScope,
        body: { kind: 'question', resolution: { state: 'pending' },
          questions: [{ id: 'native-id', question: '聚焦什么主题？', multiSelect: false,
            freeTextQuestionId: 'native-id', options: [] }] } })
      return { ok: true, page: { sessionId: id, epoch: 'epoch', fence: 3, working, items,
        actionablePromptIds: blockedOn ? [items.at(-1).itemId] : [],
        latestTurn: { itemId: 'turn', turn: { turnId: 'private-turn', userItemId: 'orca:sent',
          ...(working ? { state: 'running' } : { state: 'completed', outcome: 'success' }) } },
        submissions: [{ clientMessageId: 'sent', dispatchState: 'accepted', payloadFingerprint: 'proof' }] } }
    },
    'agent.wait': async () => {
      if (blockedOn && !waits++) return { status: 'timed_out', blockedOn,
        requestId: receipt.requestId, orcaSessionId: id }
      if (options.hold) await finish.promise
      working = false
      rows.push(message('assistant', '已整理 ' + sends.length))
      return { ...receipt, turn: 'own', outcome: 'success', status: 'done' }
    },
    'agentSession.respondToApproval': fields => {
      answers.push(fields)
      return { ok: true, value: { itemId: fields.itemId, revision: 3,
        resolution: { state: 'resolved', selectedOptionId: fields.optionId } } }
    },
    'agentSession.respondToQuestion': fields => {
      answers.push(fields)
      return { ok: true, value: { itemId: fields.itemId, revision: 2,
        resolution: { state: 'resolved', answers: fields.answers } } }
    },
    'agentSession.cancel': fields => { answers.push(fields); return { ok: true } },
  }
  const transport = {
    call: async (method, params) => { calls.push(method); return handlers[method](params) },
    creationOptions: async () => ({ agents: [
      { id: 'other', models: [{ id: 'other-model', label: 'Other', efforts: [] }] },
      { id: agent, models, permissions: ['auto'] },
      { id: 'copilot', models: [] },
      alternative,
    ] }),
    optionEnvelope: (sessionId, fence, fields, method = 'agentSession.setOption') => ({
      sessionId, method, fence, ...(method === 'agentSession.send' && { clientOperationId: 'sent', payloadFingerprint: 'proof' }),
    }),
  }
  const service = createNoteAgent({ data, getTransport: async () => { connections++; return transport } })
  const server = createServer((req, res) => service(req, res, () => res.writeHead(404).end()))
  t.after(async () => {
    finish.resolve()
    await service.shutdown()
    server.closeAllConnections()
    server.close()
    await rm(data, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const url = origin + '/api/note/agent'
  const post = (route, body = {}, headers) => fetch(url + '/' + route, {
    method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-yy-action': '1', ...headers },
    body: JSON.stringify(body),
  })
  const get = async () => {
    const state = await (await fetch(url)).json()
    assert.doesNotMatch(JSON.stringify(state), privateMarkers)
    return state
  }
  const catalog = async () => (await fetch(url + '/catalog')).json()
  const until = async test => {
    for (let attempt = 0; attempt < 80; attempt++) {
      const state = await get()
      if (test(state)) return state
      await delay(15)
    }
    assert.fail('did not observe expected Note turn state')
  }
  return { data, post, get, catalog, until, service, sends, launches, answers, calls, handlers,
    sentWith, changes, finish: finish.resolve, connections: () => connections }
}

test('Note does not contact Orca on GET, new, invalid requests or untrusted paths', async t => {
  const f = await fixture(t)
  assert.deepEqual(await f.get(), { busy: false, messages: [] })
  assert.equal((await f.post('new')).status, 200)
  for (const request of [{ action: 'connect' }, { action: 'connect', confirm: true, command: 'other' },
    { action: 'disconnect', confirm: true, botId: 'other' }, { action: 'update', confirm: true }]) {
    assert.equal((await f.post('mcp', request)).status, 400)
  }
  assert.equal((await f.post('send', chat('hello'), { origin: 'https://other.invalid' })).status, 403)
  assert.equal((await f.post('send', chat('hello'), { 'x-yy-action': '0' })).status, 403)
  for (const body of [{ ...chat('x'), path: '../README.md' }, { ...chat('x'), cwd: 'other' },
    { ...chat('x'), selection: { agent: 'other/path' } }, { ...chat('x'), selection: { permissionMode: 'auto' } },
    { ...chat('x'), selection: { model: ' ' } }, { ...chat('x'), live: 'true' },
    { ...chat('x'), path: '论文/missing.md' }, { action: 'summarize', instruction: '' }, chat(' ')]) {
    assert.equal((await f.post('send', body)).status, 400)
  }
  assert.equal(f.connections(), 0)
})

test('小记同一支线每轮使用最新的库根写作指南，不向客户端回传指南', async t => {
  const f = await fixture(t)
  const run = async instruction => {
    const result = await events(await f.post('send', { ...chat(instruction), path }))
    assert.equal(result.at(-1).type, 'done')
    assert.doesNotMatch(JSON.stringify(result), privateMarkers)
    const prompt = f.sends.at(-1).text
    assert.doesNotMatch(prompt, /YY-NESTED-RULE|正文仅供小记/)
    return prompt
  }
  assert.match(await run('整理这篇笔记'), guideMarker)
  await writeFile(join(f.data, 'AGENTS.md'), guide.replace('A17', 'B28'))
  const updated = await run('再补充一条证据')
  assert.match(updated, /YY-VAULT-RULE-B28/)
  assert.doesNotMatch(updated, guideMarker)
  assert.equal(f.launches.length, 1)
  assert.deepEqual((await f.get()).messages.map(row => row.text),
    ['整理这篇笔记', '已整理 1', '再补充一条证据', '已整理 2'])
})

test('库根 AGENTS.md 缺失、空白、损坏或为硬链接时禁止派发写入，仍能只读查阅', async t => {
  const f = await fixture(t)
  const file = join(f.data, 'AGENTS.md')
  async function blocked(body) {
    const response = await f.post('send', body)
    assert.equal(response.status, 400)
    const error = await response.json()
    assert.match(error.detail, /AGENTS\.md/)
    assert.doesNotMatch(JSON.stringify(error), privateMarkers)
    assert.ok(!error.detail.includes(basename(f.data)))
  }
  await rm(file)
  await blocked(chat('新建研究笔记'))
  for (const content of ['', ' \n\t', guide + '\0', Buffer.from([0xc3, 0x28])]) {
    await writeFile(file, content)
    await blocked(chat('新建研究笔记'))
  }
  await writeFile(file, guide)
  await link(file, join(f.data, 'alias.md'))
  await blocked(chat('/NoteDiscovery-markdown 修改笔记'))
  await blocked({ action: 'wiki', instruction: '' })
  assert.equal(f.connections(), 0)
  assert.deepEqual(f.sends, [])
  assert.deepEqual(await f.get(), { busy: false, messages: [] })
  for (const body of [chat('/yy-note-read 查找文献'), { action: 'summarize', instruction: '', path }]) {
    assert.equal((await events(await f.post('send', body))).at(-1).type, 'done')
    assert.doesNotMatch(f.sends.at(-1).text, privateMarkers)
  }
  assert.equal((await events(await f.post('send', chat('/review current')))).at(-1).type, 'done')
  assert.equal(f.sends.at(-1).text, '/review current')
})

test('小记仅图消息保留笔记上下文，图片不进状态接口，可在同一会话继续指令', async t => {
  const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(140000)])
  const uploads = []
  const f = await fixture(t, { size: bytes.length, upload: fields => uploads.push(fields) })
  const image = { name: 'example.png', mimeType: 'image/png', data: bytes.toString('base64') }
  for (const invalid of [[{ ...image, name: '../outside.png' }], [{ ...image, data: 'bad' }], [image, image, image, image, image]]) {
    assert.equal((await f.post('send', { ...chat('图'), images: invalid })).status, 400)
  }
  assert.equal(f.launches.length, 0)
  const result = await events(await f.post('send', { ...chat(''), path, images: [image], live: false }))
  assert.deepEqual(result.at(-1), { type: 'done', text: '收到图表' })
  assert.equal(uploads.length, 1)
  assert.match(f.sends[0].body.blocks[0].text, /请分析这些图片/)
  assert.match(f.sends[0].body.blocks[0].text, guideMarker)
  assert.doesNotMatch(f.sends[0].body.blocks[0].text, /YY-NESTED-RULE/)
  assert.doesNotMatch(JSON.stringify(result), privateMarkers)
  assert.ok(f.sends[0].body.blocks[0].text.includes(path))
  assert.equal(f.sends[0].body.blocks[1].type, 'image-ref')
  assert.ok(!JSON.stringify(await f.get()).includes(image.data))
  assert.equal((await events(await f.post('send', chat('再补充下')))).at(-1).type, 'done')
  assert.equal(f.launches.length, 1)
})

test('小记的命令绑定自己的支线，不接受外部会话标识，日记权限仍受开关约束', async t => {
  const f = await fixture(t)
  assert.equal((await f.post('commands', { sessionId: 'other' })).status, 400)
  assert.equal((await f.post('commands', { command: 'shell' })).status, 400)
  assert.deepEqual(await (await f.post('commands')).json(), { commands: [] })
  assert.equal(f.launches.length, 0)
  assert.equal((await f.post('send', chat('/yy-agent-diary more'))).status, 400)
  assert.equal((await events(await f.post('send', chat('/NoteDiscovery-markdown 检查格式')))).at(-1).type, 'done')
  assert.match(f.sends[0].text, /本轮使用小记的 NoteDiscovery-markdown/)
  assert.match(f.sends[0].text, guideMarker)
  const { commands } = await (await f.post('commands', { agent })).json()
  assert.ok(commands.some(row => row.name === 'review'))
  assert.equal((await events(await f.post('send', chat('/review first')))).at(-1).type, 'done')
  assert.equal(f.sends[1].text, '/review first')
})

test('小记只读查阅使用服务端笔记库和内置技能，不随请求加载私人正文', async t => {
  const f = await fixture(t)
  const file = fileURLToPath(new URL('../../backend/src/yy/skills/yy-note-read/SKILL.md', import.meta.url))
  const expected = { name: 'yy-note-read', file, vault: f.data }
  const command = '/yy-note-read 查找相关论文'
  assert.equal((await f.post('send', { ...chat(command), noteReader: { vault: 'outside' } })).status, 400)
  assert.equal(f.sends.length, 0)
  for (const body of [chat(command), chat('继续核对结论'), { action: 'summarize', instruction: '', path }]) {
    const result = await events(await f.post('send', body))
    assert.equal(result.at(-1).type, 'done')
    const prompt = f.sends.at(-1).text
    assert.match(prompt, /只查资料，不写入/)
    assert.doesNotMatch(prompt, /正文仅供小记/)
    if (body.action === 'summarize' || body.instruction === command) assert.doesNotMatch(prompt, privateMarkers)
    else assert.match(prompt, guideMarker)
    const context = JSON.parse(prompt.trim().split('\n').at(-1))
    assert.deepEqual(context.笔记只读技能, expected)
    if (body.action === 'chat') assert.equal(context.用户需求, body.instruction)
    const visible = JSON.stringify([result, await f.get()])
    assert.ok(!visible.includes(basename(f.data)))
    assert.doesNotMatch(visible, privateMarkers)
    assert.doesNotMatch(visible, /SKILL\.md|正文仅供小记/)
  }
})

test('Note passes only the server vault to verified 小记 side chats and never registers a folder', async t => {
  const f = await fixture(t)
  const run = async body => (await events(await f.post('send', body))).at(-1)
  assert.deepEqual(await run({ action: 'summarize', instruction: '', path }), { type: 'done', text: '已整理 1' })
  assert.deepEqual(await run(chat('更简洁一些')), { type: 'done', text: '已整理 2' })
  assert.equal(f.launches.length, 1)
  assert.deepEqual(f.launches[0], { botId: bot.id })
  assert.equal(f.sends[0].id, f.sends[1].id)
  assert.ok(f.sends[0].text.includes(path))
  assert.ok(f.sends[0].text.includes(JSON.stringify(f.data)))
  assert.match(f.sends[0].text, /不修改任何文件/)
  assert.match(f.sends[0].text, /yy-note MCP.*get_note.*search_notes.*get_backlinks.*相对路径/)
  assert.doesNotMatch(f.sends[0].text, /正文仅供小记/)
  assert.deepEqual((await f.get()).messages.map(m => m.text), ['总结当前笔记', '已整理 1', '更简洁一些', '已整理 2'])
  assert.equal((await f.post('new')).status, 200)
  assert.equal((await f.get()).messages.length, 0)
  assert.equal((await run({ action: 'wiki', instruction: '' })).type, 'done')
  assert.notEqual(f.sends[2].id, f.sends[0].id)
  assert.match(f.sends[2].text, /Wiki\/索引\.md/)
  assert.match(f.sends[2].text, /排除个人笔记、各项目思路/)
  assert.match(f.sends[2].text, /<!-- YY:小记 Wiki -->/)
  assert.match(f.sends[2].text, guideMarker)
  assert.doesNotMatch(f.sends[2].text, /YY-NESTED-RULE/)
  await f.get()
  assert.doesNotMatch(f.sends[2].text, /yy-note-read|笔记只读技能/)
  assert.doesNotMatch(f.sends[2].text, /当前笔记"/)
  assert.equal(f.calls.some(method => /^(repo|worktree)\./.test(method)), false)
})

test('小记首轮工具被截短仍能在原支线续问，拒收截短回答和其他会话的历史', async t => {
  for (const fault of historyFaults) {
    const f = await fixture(t)
    shortenFirstTool(f.handlers, fault)
    const run = async text => (await events(await f.post('send', { ...chat(text), live: false }))).at(-1)
    const first = await run('检索笔记')
    if (fault) assert.equal(first.type, 'error', fault)
    else {
      assert.deepEqual(first, { type: 'done', text: '已整理 1' })
      assert.deepEqual(await run('继续整理'), { type: 'done', text: '已整理 2' })
      assert.equal(f.sends[0].id, f.sends[1].id)
    }
    assert.equal(f.launches.length, 1)
    assert.equal(f.sends.length, fault ? 1 : 2)
  }
})

test('小记 inherits a local Bot model, streams owned text and verifies explicit approval without resending', async t => {
  const f = await fixture(t, { hold: true, approval: true, bots: [{ ...bot,
    launch: { model: 'demo', options: { effort: 'medium', permission: 'auto' } } }] })
  const response = await f.post('send', { ...chat('请整理索引'), live: true })
  const current = await f.until(state => state.snapshot && state.prompt)
  assert.equal(current.snapshot, '检索中')
  assert.equal(current.model, 'demo')
  assert.equal(current.effort, 'medium')
  assert.equal(current.live, true)
  assert.deepEqual(f.sentWith, [{ model: 'demo', effort: 'medium' }])
  assert.deepEqual(f.changes, [{ key: 'effort', value: 'medium' }])
  assert.doesNotMatch(JSON.stringify(current), /private-|native-allow|proof/)
  assert.equal((await f.post('new')).status, 409)
  assert.equal((await f.post('send', chat('重复提交'))).status, 409)
  const choice = { promptId: current.prompt.id, optionId: 'o1' }
  assert.equal((await f.post('answer', { ...choice, optionId: 'native-allow' })).status, 409)
  assert.equal(f.answers.length, 0)
  assert.equal((await f.post('answer', choice)).status, 200)
  assert.equal((await f.post('answer', choice)).status, 409)
  assert.equal(f.answers.length, 1)
  assert.equal(f.answers[0].optionId, 'native-allow')
  f.finish()
  const stream = await events(response)
  assert.ok(stream.some(frame => frame.type === 'delta' && frame.text === '检索中'))
  assert.deepEqual(stream.at(-1), { type: 'done', text: '已整理 1' })
  assert.equal(f.sends.length, 1)
})

test('Note stop targets this verified native turn and clears busy state', async t => {
  const f = await fixture(t, { hold: true })
  const response = await f.post('send', chat('整理'))
  await f.until(state => state.snapshot)
  assert.ok(f.service.busy())
  assert.equal((await f.post('stop')).status, 200)
  assert.equal((await events(response)).at(-1).type, 'error')
  assert.equal(f.answers[0].turnId, 'private-turn')
  assert.equal(f.answers[0].envelope.method, 'agentSession.cancel')
  assert.equal(f.service.busy(), false)
})

test('Note rejects missing, disabled or ambiguous 小记 without falling back to another agent', async t => {
  for (const [expected, options] of [
    ['missing', { bots: [] }],
    ['missing', { bots: [{ ...bot, hostId: 'remote' }, { ...bot, name: '小编' }] }],
    ['unavailable', { enabled: false }],
    ['unavailable', { bots: [{ ...bot, paused: true }] }],
    ['unavailable', { bots: [bot, { ...bot, id: 'duplicate' }] }],
    ['unavailable', { bots: [{ ...bot, agent: 'not-installed' }] }],
  ]) {
    const f = await fixture(t, options)
    const info = await f.catalog()
    assert.equal(info.state, expected)
    assert.ok(info.hint)
    assert.deepEqual(info.models, [])
    assert.equal((await events(await f.post('send', chat('整理')))).at(-1).type, 'error')
    assert.equal(f.launches.length, 0)
    assert.equal(f.sends.length, 0)
  }
})

test('小记 exposes only enabled harnesses and switches model and effort on the same native chat', async t => {
  const enabled = { ...bot, launch: { model: 'demo', options: { effort: 'medium' } } }
  const f = await fixture(t, { bots: [enabled] })
  const info = await f.catalog()
  assert.equal(info.workspace, undefined)
  assert.deepEqual(info.agents, [{ id: agent, model: 'demo', effort: 'medium', models }])
  assert.equal(info.state, 'ready')
  assert.equal(info.agent, agent)
  assert.equal(info.model, 'demo')
  assert.equal(info.effort, 'medium')
  assert.deepEqual(info.models, models)
  assert.doesNotMatch(JSON.stringify(info), /private-bot|other-model|permissions/)
  assert.equal(f.launches.length, 0)
  for (const [index, selection] of [
    { model: 'advanced', effort: 'high' }, { effort: 'low' }, undefined,
  ].entries()) {
    const frames = await events(await f.post('send', { ...chat('任务' + index), selection }))
    assert.equal(frames.at(-1).type, 'done')
  }
  assert.deepEqual(f.sentWith, [
    { model: 'advanced', effort: 'high' }, { model: 'demo', effort: 'low' }, { model: 'demo', effort: 'medium' },
  ])
  assert.equal(f.launches.length, 1)
  assert.equal(f.calls.includes('bots.update'), false)
  enabled.id = 'replacement'
  assert.equal((await events(await f.post('send', chat('下一轮')))).at(-1).type, 'error')
  assert.equal(f.sends.length, 3)
})

test('小记 no longer queries or exposes the workspace in the harness catalog', async t => {
  const f = await fixture(t, { bots: [{ ...bot, folderWorkspaceId: 'private-folder' }] })
  const info = await f.catalog()
  assert.equal(info.state, 'ready')
  assert.equal(info.workspace, undefined)
  assert.equal(info.botWorkspace, undefined)
  assert.doesNotMatch(JSON.stringify(info), /private-folder/)
  assert.equal(f.calls.includes('worktree.show'), false)
})

const available = {
  installed: [agent, 'claude'], offered: [{ agent }, { agent: 'claude' }],
  settings: { agentChoices: { defaults: { claude: { model: 'note-model', options: { effort: 'high' } } } } },
  bots: [{ ...bot, launch: { model: 'demo', options: { effort: 'medium' } } }],
}

test('小记 starts a native side chat on the selected harness, independently of the Bot launch defaults', async t => {
  const f = await fixture(t, available)
  const info = await f.catalog()
  assert.equal(info.agent, 'codex')
  assert.equal(info.model, 'demo')
  assert.deepEqual(info.agents, [
    { id: agent, models, model: 'demo', effort: 'medium' },
    { ...alternative, model: 'note-model', effort: 'high' },
  ])
  const run = async selection => (await events(await f.post('send', { ...chat('总结'), selection }))).at(-1)
  assert.equal((await run({ agent: 'claude' })).type, 'done')
  assert.equal((await run({ agent: 'claude', model: 'alternate', effort: 'low' })).type, 'done')
  assert.equal((await run({ agent: 'claude' })).type, 'done')
  assert.equal((await f.get()).agent, 'claude')
  assert.deepEqual(f.launches, [{ botId: bot.id, agent: 'claude' }])
  assert.deepEqual(f.sentWith, [
    { model: 'note-model', effort: 'high' },
    { model: 'alternate', effort: 'low' },
    { model: 'note-model', effort: 'high' },
  ])
  assert.equal(f.calls.includes('bots.update'), false)
})

test('a Harness without published models keeps its native default through a reload', async t => {
  const f = await fixture(t, {
    installed: [agent, 'copilot'], offered: [{ agent }, { agent: 'copilot' }],
    initial: { model: 'runtime-only', effort: 'implicit' },
  })
  const request = { ...chat('请总结'), selection: { agent: 'copilot' } }
  assert.equal((await events(await f.post('send', request))).at(-1).type, 'done')
  const state = await f.get()
  assert.equal(state.agent, 'copilot')
  assert.equal(state.model, undefined)
  assert.equal(state.effort, undefined)
  assert.equal((await events(await f.post('send', { ...request, instruction: '请继续' }))).at(-1).type, 'done')
  assert.deepEqual(f.launches, [{ botId: bot.id, agent: 'copilot' }])
  assert.equal(f.changes.length, 0)
})

test('unavailable harnesses and cross-harness model choices never send a message or silently fall back', async t => {
  for (const change of [
    { installed: [agent] }, { settings: { disabledTuiAgents: ['claude'] } },
    { offered: [{ agent }, { agent: 'claude', unavailable: true }] },
    { offered: [{ agent }] },
  ]) {
    const f = await fixture(t, { ...available, ...change })
    assert.deepEqual((await f.catalog()).agents.map(row => row.id), [agent])
    const frames = await events(await f.post('send', { ...chat('整理'), selection: { agent: 'claude' } }))
    assert.equal(frames.at(-1).type, 'error')
    assert.equal(f.launches.length, 0)
    assert.equal(f.sends.length, 0)
  }
  const f = await fixture(t, { ...available, actualAgent: 'codex' })
  for (const selection of [
    { agent: 'other' }, { agent: 'claude', model: 'demo' },
    { agent: 'codex', model: 'note-model' }, { agent: 'claude', effort: 'low' },
  ]) {
    const frames = await events(await f.post('send', { ...chat('整理'), selection }))
    assert.equal(frames.at(-1).type, 'error')
  }
  assert.equal(f.launches.length, 0)
  const frames = await events(await f.post('send', { ...chat('整理'), selection: { agent: 'claude' } }))
  assert.equal(frames.at(-1).type, 'error')
  assert.equal(f.launches.length, 1)
  assert.equal(f.sends.length, 0)
  assert.equal(f.changes.length, 0)
})

test('follow Bot restores the native launch values when no defaults were explicitly saved', async t => {
  const f = await fixture(t)
  await events(await f.post('send', { ...chat('自选'), selection: { model: 'advanced', effort: 'high' } }))
  await events(await f.post('send', chat('跟随小记')))
  assert.deepEqual(f.sentWith, [{ model: 'advanced', effort: 'high' }, { model: 'demo', effort: 'low' }])
  assert.equal(f.launches.length, 1)
})

test('if an old host cannot identify the original defaults, Note never sends with a stale override', async t => {
  const f = await fixture(t, { initial: {} })
  await events(await f.post('send', { ...chat('自选'), selection: { model: 'advanced', effort: 'high' } }))
  assert.equal((await events(await f.post('send', chat('跟随小记')))).at(-1).type, 'error')
  assert.deepEqual(f.sentWith, [{ model: 'advanced', effort: 'high' }])
})

test('missing model, unsupported effort or native refusal never dispatches a paid message', async t => {
  const f = await fixture(t, { refuse: true })
  for (const selection of [{ model: 'other-model' }, { model: 'demo', effort: 'high' }]) {
    assert.equal((await events(await f.post('send', { ...chat('整理'), selection }))).at(-1).type, 'error')
  }
  assert.equal(f.launches.length, 0)
  const frames = await events(await f.post('send', { ...chat('整理'), selection: { model: 'advanced' } }))
  assert.equal(frames.at(-1).type, 'error')
  assert.equal(f.sends.length, 0)
  assert.equal(f.changes.length, 1)
})

test('Note refuses the main chat, closed chats and a changed chat when authorizing a prompt', async t => {
  for (const sideChat of [{ home: true }, { closed: true }, { id: 'foreign' }]) {
    const f = await fixture(t, { sideChat })
    assert.equal((await events(await f.post('send', chat('整理')))).at(-1).type, 'error')
    assert.equal(f.sends.length, 0)
    assert.equal(f.changes.length, 0)
  }
  const sideChat = {}
  const f = await fixture(t, { sideChat, hold: true, approval: true })
  const response = await f.post('send', chat('整理'))
  const { prompt } = await f.until(state => state.prompt)
  sideChat.closed = true
  assert.equal((await f.post('answer', { promptId: prompt.id, optionId: 'o1' })).status, 409)
  assert.equal(f.answers.length, 0)
  f.finish()
  await events(response)
})

test('ordinary mode still shows approvals and returns only the verified final reply', async t => {
  const f = await fixture(t, { hold: true, approval: true })
  const response = await f.post('send', { ...chat('整理索引'), live: false })
  const state = await f.until(s => s.prompt)
  assert.equal(state.live, false)
  assert.equal(state.snapshot, '')
  assert.equal((await f.post('answer', { promptId: state.prompt.id, optionId: 'o1' })).status, 200)
  f.finish()
  const frames = await events(response)
  assert.equal(frames.some(frame => frame.type === 'delta'), false)
  assert.deepEqual(frames.at(-1), { type: 'done', text: '已整理 1' })
})

test('a detached viewer can resume a question in the same active turn without replaying the task', async t => {
  const f = await fixture(t, { hold: true, question: true })
  const response = await f.post('send', chat('分析论文'))
  await response.body.cancel()
  const { prompt } = await f.until(state => state.prompt)
  assert.equal(prompt.kind, 'question')
  assert.doesNotMatch(JSON.stringify(prompt), /private-question|native-id/)
  assert.equal((await f.post('answer', { promptId: prompt.id,
    answers: [{ questionId: 'q1', optionIds: [], other: '实验设计' }] })).status, 200)
  assert.deepEqual(f.answers[0].answers, [{ questionId: 'native-id', optionIds: [], other: '实验设计' }])
  f.finish()
  const state = await f.until(s => !s.busy)
  assert.equal(state.messages.at(-1).text, '已整理 1')
  assert.equal(f.sends.length, 1)
})
