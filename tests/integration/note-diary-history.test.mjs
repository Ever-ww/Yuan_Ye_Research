import assert from 'node:assert/strict'
import test from 'node:test'
import { readDiaryHistory } from '../../backend/src/note/diary-history.mjs'

const date = '2026-12-20'
const at = (hour, minute = 0, second = 0) => new Date(2026, 11, 20, hour, minute, second).getTime()
const item = (sequence, observedAt, body, turn = 't' + sequence) => ({
  itemId: 'i' + sequence, sequence, observedAt, turnScope: { kind: 'turn', turnItemId: turn }, body,
})
const message = (n, time, text, role = 'user', turn) => item(n, time, {
  kind: 'message', role, blocks: [{ type: 'text', text }],
}, turn)
const page = (sessionId, items, more = {}) => ({
  ok: true, page: { sessionId, epoch: 'e', fence: 5, items, hasOlder: false, ...more },
})
const session = (sessionId, fields = {}) => ({
  executionHostId: 'local', structuredSession: { sessionId }, ...fields,
})

function fake(overrides = {}) {
  const methods = {
    'aiVault.listSessions': () => ({ sessions: [] }),
    'agent.list': () => ({ agents: [] }),
    'bots.list': () => ({ bots: [] }),
    ...overrides,
  }
  const calls = []
  return {
    calls,
    call(method, params) {
      calls.push([method, params])
      return methods[method](params)
    },
  }
}

test('includes archived, open, Bot home and closed side chats once, with exact local day boundaries', async () => {
  const before = { epoch: 'e', sequence: 3 }
  const transport = fake({
    'aiVault.listSessions': () => ({ sessions: [
      session('closed', { title: 'excluded', previewMessages: ['excluded'] }),
      session('old', { updatedAt: new Date(at(-1)).toISOString() }),
      session('future', { createdAt: new Date(at(24)).toISOString(), updatedAt: new Date(at(25)).toISOString() }),
      session('active'), session('main'), session('remote', { executionHostId: 'other' }),
      { executionHostId: 'local', title: 'excluded external transcript' },
    ] }),
    'agent.list': () => ({ agents: [
      { kind: 'chat', orcaSessionId: 'active', hostId: 'local', repo: '研究甲' },
      { kind: 'chat', orcaSessionId: 'second', hostId: 'local', repo: '研究乙' },
      { kind: 'terminal', hostId: 'local' }, { kind: 'chat', hostId: 'remote' },
    ] }),
    'bots.list': () => ({ bots: [{ id: 'b', name: '小记' }, { id: 'r', hostId: 'remote' }] }),
    'bots.chats': () => ({ chats: [
      { id: 'main', home: true, title: 'excluded', lastAsked: 'excluded' },
      { id: 'side', home: false, closed: true, lastActivityAt: at(18) },
      { id: 'remote', reason: 'other-host' },
    ] }),
    'agentSession.history': ({ sessionId: id, direction }) => {
      if (id === 'closed') return direction === 'tail'
        ? page(id, [message(3, at(23, 59, 59), 'last', 'assistant'), message(4, at(24), 'excluded')],
          { hasOlder: true, window: { oldest: before } })
        : page(id, [message(1, at(0) - 1, 'excluded'), message(2, at(0), 'first')])
      return page(id, [message(1, at(10), id)])
    },
  })
  const result = await readDiaryHistory(transport, date)
  assert.equal(result.complete, true)
  assert.deepEqual(result.entries.map(e => e.text), ['first', 'active', 'main', 'second', 'side', 'last'])
  assert.equal(result.entries[0].time, '00:00:00')
  assert.equal(result.entries.at(-1).time, '23:59:59')
  assert.match(result.entries[1].chat, /研究甲/)
  assert.match(result.entries[2].chat, /小记·主聊天/)
  assert.match(result.entries[4].chat, /小记·支线/)
  assert.doesNotMatch(JSON.stringify(result), /excluded/)
  assert.deepEqual(transport.calls[0], ['aiVault.listSessions', { unlimited: true }])
  assert.deepEqual(transport.calls[3], ['bots.chats', { botId: 'b', all: true }])
  assert.deepEqual(transport.calls.find(([, p]) => p?.direction === 'before')[1],
    { sessionId: 'closed', direction: 'before', cursor: before, limit: 200 })
})

test('keeps tool evidence but drops sensitive lines, inputs, raw reads, MCP output, patches and reasoning', async () => {
  const command = { kind: 'tool-call', name: 'exec_command', state: 'completed', exitCode: 0,
    input: 'excluded', output: { head: '18 passed\naccuracy=0.91\nAPI_KEY=excluded\nexcluded', truncated: true } }
  const result = await readDiaryHistory(fake({
    'aiVault.listSessions': () => ({ sessions: [session('chat')] }),
    'agentSession.history': () => page('chat', [
      message(1, at(1), '研究项目\norca://pair?code=excluded\nhttps://excluded\nC:\\excluded\\paper\nAuthorization: excluded'),
      item(2, at(2), command),
      item(3, at(3), { ...command, name: 'read', output: { head: 'accuracy=excluded' } }),
      item(4, at(4), { ...command, mcpIdentity: {}, output: { head: 'accuracy=excluded' } }),
      item(5, at(5), { kind: 'diff', path: 'C:\\excluded\\run.py', patch: { head: 'excluded' } }),
      item(6, at(6), { kind: 'status', failure: true, text: '训练失败' }),
      message(7, at(7), 'excluded', 'reasoning'),
      message(8, at(8), '长'.repeat(3001) + '训练完成', 'assistant'),
      item(9, at(24), command),
    ]),
  }), date)
  assert.equal(result.complete, true)
  assert.doesNotMatch(JSON.stringify(result), /excluded/)
  assert.deepEqual(result.entries.map(e => e.role), ['user', 'tool', 'tool', 'tool', 'tool', 'error', 'assistant'])
  assert.equal(result.entries[1].text, '命令已返回，退出码 0\n18 passed\naccuracy=0.91')
  assert.equal(result.entries[1].shortened, true)
  assert.match(result.entries[4].text, /run\.py/)
  assert.equal(result.entries.at(-1).text.length, 3000)
  assert.match(result.entries.at(-1).text, /训练完成$/)
  assert.equal(result.entries.at(-1).shortened, true)
})

test('科研日记只记录实际任务，剔除 YY 注入的库根指南和其中的示例', async () => {
  const guide = '[YY:NOTE:GUIDE] ' + JSON.stringify({ file: 'AGENTS.md', markdown: '示例实验'.repeat(1500) })
  const result = await readDiaryHistory(fake({
    'aiVault.listSessions': () => ({ sessions: [session('chat')] }),
    'agentSession.history': () => page('chat', [
      message(1, at(1), '写入笔记\n' + guide + '\n用户需求是记录今天的误差分析'),
    ]),
  }), date)
  assert.equal(result.entries[0].text, '写入笔记\n用户需求是记录今天的误差分析')
  assert.equal(result.entries[0].shortened, undefined)
})

test('retains standalone dependency errors and dates results by completion across midnight', async () => {
  const failed = (sequence, time, head) => item(sequence, time, {
    kind: 'tool-call', name: 'shell', state: 'failed', durationMs: 2000, exitCode: 1, output: { head },
  })
  const result = await readDiaryHistory(fake({
    'aiVault.listSessions': () => ({ sessions: [session('chat')] }),
    'agentSession.history': () => page('chat', [
      failed(1, at(0) - 1000, "ModuleNotFoundError: No module named 'numpy'"),
      failed(2, at(1), '缺少依赖 numpy'),
      failed(3, at(24) - 1000, '缺少依赖 excluded'),
    ]),
  }), date)
  assert.deepEqual(result.entries.map(e => e.time), ['00:00:01', '01:00:02'])
  assert.equal(result.entries[0].text, "命令失败，退出码 1\nModuleNotFoundError: No module named 'numpy'")
  assert.equal(result.entries[1].text, '命令失败，退出码 1\n缺少依赖 numpy')
  assert.doesNotMatch(JSON.stringify(result), /excluded/)
})

test('excludes diary prompts and outputs spanning midnight while retaining the next user question', async () => {
  const result = await readDiaryHistory(fake({
    'aiVault.listSessions': () => ({ sessions: [session('chat')] }),
    'agentSession.history': () => page('chat', [
      message(1, at(-1), '[YY:NOTE:DIARY:v1] excluded', 'user', 'd'),
      message(2, at(0), 'excluded', 'assistant', 'd'),
      message(3, at(1), '问题'),
      item(4, at(2), { kind: 'tool-call', name: 'shell', state: 'completed' }, 'd'),
      message(5, at(3), '[YY:NOTE:DIARY:v1] excluded', 'user', 'd2'),
      message(6, at(4), 'excluded', 'assistant', 'd2'),
    ]),
  }), date)
  assert.deepEqual(result.entries.map(e => e.text), ['问题'])
})

test('identifies an Orca diary automation by its origin even when the prompt is wrapped', async () => {
  const run = (sequence, name) => item(sequence, at(1), {
    kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'Orca 交付 ' + name }],
    origin: 'automation-run', automationRun: { automation: { name } },
  })
  const result = await readDiaryHistory(fake({
    'agent.list': () => ({ agents: [{ kind: 'chat', orcaSessionId: 'chat' }] }),
    'agentSession.history': () => page('chat', [
      run(1, 'YY · 小记 · 每日科研日记'),
      message(2, at(1), 'excluded', 'assistant', 't1'),
      run(3, '模型验证'),
      message(4, at(2), '验证完成', 'assistant', 't3'),
      message(5, at(3), '解释 [YY:NOTE:DIARY:v1]'),
    ]),
  }), date)
  assert.deepEqual(result.entries.map(e => e.text), ['Orca 交付 模型验证', '验证完成', '解释 [YY:NOTE:DIARY:v1]'])
})

test('keeps verified exchanges when a later page fails, without attributing orphaned replies', async () => {
  const result = await readDiaryHistory(fake({
    'aiVault.listSessions': () => ({ sessions: [session('chat')] }),
    'agentSession.history': ({ direction }) => {
      if (direction === 'before') throw Error('private')
      return page('chat', [
        message(3, at(2), 'excluded', 'assistant'),
        message(4, at(3), '复现结果'),
        message(5, at(4), '问题已定位', 'assistant'),
      ], { hasOlder: true, window: { oldest: { epoch: 'e', sequence: 3 } } })
    },
  }), date)
  assert.equal(result.complete, false)
  assert.deepEqual(result.entries.map(e => e.text), ['复现结果', '问题已定位'])
  assert.doesNotMatch(JSON.stringify(result), /private|excluded/)
})

test('a recovered page with old timestamps is not a safe stopping point', async () => {
  const result = await readDiaryHistory(fake({
    'aiVault.listSessions': () => ({ sessions: [session('chat')] }),
    'agentSession.history': ({ direction }) => direction === 'tail'
      ? page('chat', [{ ...message(2, at(-1), 'excluded'), recovered: true }],
        { hasOlder: true, window: { oldest: { epoch: 'e', sequence: 2 } } })
      : page('chat', [message(1, at(1), '研究计划')]),
  }), date)
  assert.equal(result.complete, true)
  assert.deepEqual(result.entries.map(e => e.text), ['研究计划'])
})

test('missing archive cannot be mistaken for inactivity and still returns the available live evidence', async () => {
  const result = await readDiaryHistory(fake({
    'aiVault.listSessions': () => { throw Error('private') },
    'agent.list': () => ({ agents: [{ kind: 'chat', orcaSessionId: 'chat' }] }),
    'agentSession.history': () => page('chat', [message(1, at(12), '问题')]),
  }), date)
  assert.equal(result.complete, false)
  assert.match(result.issues[0], /历史会话目录/)
  assert.doesNotMatch(JSON.stringify(result), /private/)
  assert.deepEqual(result.entries.map(e => e.text), ['问题'])
  assert.deepEqual(await readDiaryHistory(fake(), date), { date, complete: true, issues: [], entries: [] })
})

test('invalid cursors, wrong session and unavailable history are incomplete, never an empty day', async () => {
  for (const response of [
    page('chat', [], { hasOlder: true, window: { oldest: { epoch: 'e', sequence: 1 } } }),
    page('chat', [message(1, undefined, 'excluded')]),
    page('other', [message(1, at(8), 'excluded')]), { ok: false },
  ]) {
    const transport = fake({
      'aiVault.listSessions': () => ({ sessions: [session('chat')] }),
      'agentSession.history': () => response,
    })
    const result = await readDiaryHistory(transport, date)
    assert.equal(result.complete, false)
    assert.ok(result.issues.length)
    assert.ok(transport.calls.length <= 5)
    assert.deepEqual(result.entries, [])
  }
})

test('invalid dates and an already cancelled request do not touch Orca', async () => {
  const transport = fake()
  for (const invalid of ['2026-02-29', '2026-12-32', '2026-13-01', '2026-1-5', '../', null]) {
    await assert.rejects(readDiaryHistory(transport, invalid), /日期/)
  }
  await assert.rejects(readDiaryHistory(transport, date, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.deepEqual(transport.calls, [])
})
