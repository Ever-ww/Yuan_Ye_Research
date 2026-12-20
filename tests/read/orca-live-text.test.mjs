import assert from 'node:assert/strict'
import test from 'node:test'
import { createLiveText } from '../../backend/src/orca/orca-live-text.cjs'

const chat = { sessionId: 'chat', epoch: 'journal', operationId: 'op:7', fingerprint: 'fingerprint' }
const receipt = { orcaSessionId: 'external', requestId: 'request', chat }
const prompt = '只翻译本轮。\n本轮编号 7\n{"passage":"Hello."}'
const submission = {
  clientMessageId: chat.operationId, payloadFingerprint: chat.fingerprint,
  dispatchState: 'accepted', providerItemId: null,
}
const turnScope = { kind: 'turn', turnItemId: 'turn' }
const message = (role, text) => ({ kind: 'message', role, blocks: [{ type: 'text', text }] })
const user = { itemId: 'orca:op%3A7', sequence: 3, revision: 1, body: message('user', prompt) }
const latestTurn = { itemId: 'turn', turn: { state: 'running', userItemId: user.itemId } }
const answer = (text, extra = {}) => ({
  itemId: 'reply', revision: 1, sequence: 5, turnScope, body: message('assistant', text), ...extra,
})
const append = (from, text) => answer('', { textAppend: { from, text } })
const snapshot = (items, extra = {}) => ({
  type: 'snapshot', sessionId: 'chat',
  page: { sessionId: 'chat', epoch: 'journal', latestTurn, submissions: [submission], items, ...extra },
})
const batch = (items, extra = {}) => ({
  type: 'batch', sessionId: 'chat',
  batch: { cursor: { epoch: 'journal', sequence: 5 }, submissions: [], removedItemIds: [], items, ...extra },
})
function preview(events, sent = receipt) {
  const emitted = []
  const accept = createLiveText(sent, prompt, text => emitted.push(text))
  for (const event of events) accept(event)
  return emitted
}

test('live updates keep the same cursor and revision, and from counts raw UTF-16 units', () => {
  const first = '译'
  const second = '文 🧬\n'
  const third = '\n  下一行'
  const full = first + second + third
  assert.deepEqual(preview([
    snapshot([user, answer(first)]),
    batch([append(first.length, second)]),
    batch([append((first + second).length, third)]),
    batch([answer(full, { revision: 2 })]),
    batch([{ ...append(full.length, '。'), revision: 2, body: { ...message('assistant', ''), completedAt: 88 } }]),
    { type: 'end' },
    batch([answer(full + '。其他内容')]),
  ]), [first, second, third, '。'])
})

test('a pending send can be accepted after the opening snapshot, with metadata in separate batches', () => {
  const previous = { ...user, sequence: 1, itemId: 'orca:prev', body: message('user', '上轮') }
  assert.deepEqual(preview([
    snapshot([previous, answer('旧回复', { itemId: 'old', sequence: 2, turnScope: { kind: 'thread' } })],
      { latestTurn: null, submissions: [] }),
    batch([user], { submissions: [{ ...submission, dispatchState: 'pending' }] }),
    { ...batch([], { submissions: [submission] }), latestTurn },
    batch([answer('新')]),
    batch([append(1, '译'), append(2, '文')]),
  ]), ['新', '译文'])
})

test('a turn may precede its dispatch acknowledgement and split a UTF-16 pair across frames', () => {
  assert.deepEqual(preview([
    snapshot([user, answer('图')], { submissions: [{ ...submission, dispatchState: 'pending' }] }),
    batch([append(1, '\ud83e')]),
    batch([append(2, '\uddec')], { submissions: [submission] }),
  ]), ['图', '🧬'])
})

test('queued handoff may have a new submission key and a provider turn anchor', () => {
  const queued = {
    ...submission, queuedMessageId: chat.operationId, clientMessageId: 'next', providerItemId: 'provider',
  }
  const turn = { state: 'running', userItemId: queued.providerItemId }
  const legacy = { itemId: 'turn', sequence: 4, body: { kind: 'status', turnLifecycle: turn } }
  assert.deepEqual(preview([
    snapshot([{ ...user, itemId: 'orca:next' }, legacy, answer('本轮')], {
      latestTurn: undefined, submissions: [queued],
    }),
  ]), ['本轮'])
})

test('a start acknowledgement can identify a turn with no userItemId, but cannot override another user', () => {
  const started = { ...submission, answeredInTurn: { via: 'start', turnItemId: 'turn' } }
  const page = {
    submissions: [started],
    latestTurn: { itemId: 'turn', turn: { state: 'running' } },
  }
  assert.deepEqual(preview([
    snapshot([user, answer('译')], page),
    batch([append(1, '文')]),
  ]), ['译', '文'])
  const other = { ...submission, clientMessageId: 'second', answeredInTurn: { via: 'steer', turnItemId: 'turn' } }
  for (const extra of [
    { ...page, submissions: [started, other] },
    { ...page, latestTurn: { itemId: 'turn', turn: { state: 'running', userItemId: 'orca:other' } } },
    { ...page, submissions: [{ ...started, answeredInTurn: { via: 'start', turnItemId: 'other' } }] },
    { ...page, submissions: [submission] },
  ]) assert.deepEqual(preview([snapshot([user, answer('无关')], extra)]), [])
})

test('a missing legacy scope only allows one answer after a verified user and an unambiguous turn', () => {
  const legacy = answer('译', { turnScope: undefined })
  assert.deepEqual(preview([
    snapshot([user, legacy]),
    batch([{ ...append(1, '文'), turnScope: undefined }]),
  ]), ['译', '文'])
  for (const rows of [
    [user, answer('线程消息', { turnScope: { kind: 'thread' } })],
    [user, legacy, { ...legacy, itemId: 'competing' }],
    [user, { itemId: 'other', sequence: 4, body: { kind: 'turn' } }, legacy],
    [{ ...user, itemId: 'previous', sequence: 1, turnScope }, user, legacy],
  ]) assert.deepEqual(preview([snapshot(rows)]), [])
})

test('never display reasoning, other turns, subagents, or mixed tool blocks', () => {
  const thought = { ...answer('思考'), itemId: 'thought', body: message('reasoning', '思考') }
  const mixed = message('assistant', '不显示')
  mixed.blocks.push({ type: 'tool-call' })
  assert.deepEqual(preview([
    snapshot([user, thought]),
    batch([{ ...thought, body: message('reasoning', ''), textAppend: { from: 2, text: '更多' } }]),
    batch([answer('子代理', { agentId: 'worker' }), answer('后台', { producerKind: 'background' })]),
    batch([answer('其他轮', { itemId: 'other', turnScope: { kind: 'turn', turnItemId: 'different' } })]),
    batch([answer('无关', { body: mixed })]),
    batch([answer('译文')]),
  ]), ['译文'])
})

test('invalid or ambiguous receipts, prompts, turns, submissions and tools never yield a preview', () => {
  const event = snapshot([user, answer('无关回复')])
  for (const sent of [{}, { chat: {} }, { chat: { ...chat, epoch: 1 } },
    ...Object.keys(chat).map(key => ({ chat: { ...chat, [key]: 'other' } }))]) {
    assert.deepEqual(preview([event], sent), [])
  }
  for (const changed of [
    { payloadFingerprint: 'different' }, { clientMessageId: 'other' },
    { dispatchState: 'rejected' }, { answeredInTurn: { via: 'steer', turnItemId: 'turn' } },
  ]) {
    assert.deepEqual(preview([snapshot(event.page.items, { submissions: [{ ...submission, ...changed }] })]), [])
  }
  for (const invalid of [
    { ...event, sessionId: 'other' },
    snapshot(event.page.items, { sessionId: 'other' }),
    snapshot(event.page.items, { submissions: {} }),
    snapshot(event.page.items, { submissions: [{ ...submission, clientMessageId: '\ud800', queuedMessageId: chat.operationId }] }),
    snapshot(event.page.items, { latestTurn: { ...latestTurn, itemId: 'other' } }),
    snapshot(event.page.items, { latestTurn: { ...latestTurn, turn: { state: 'running', userItemId: 'other' } } }),
    snapshot([{ ...user, body: message('user', prompt + ' extra') }, answer('无关')]),
    snapshot([{ ...user, itemId: 'other' }, answer('无关')]),
    snapshot([user, answer('截断', { shortened: true })]),
    snapshot([user, { itemId: 'tool', sequence: 4, body: { kind: 'tool-call' } }, answer('无关')]),
    snapshot([user, { ...user, itemId: 'other', sequence: 4 }, answer('无关')]),
  ]) assert.deepEqual(preview([invalid]), [])
})

test('removed, stale, malformed or rewritten text cannot corrupt an already visible prefix', () => {
  assert.deepEqual(preview([
    snapshot([user, answer('译')]),
    batch([append(0, '错误')]),
    batch([append(1, '未恢复基线')]),
    batch([answer('译文', { revision: 2 })]),
    batch([answer('译文过期')]),
    batch([], { removedItemIds: ['reply'] }),
    batch([append(2, '错误')]),
    { ...snapshot([user, answer('译文。')]), type: 'reset' },
    batch([answer('改写了前缀')]),
    batch([answer('译文。其他')], { cursor: { epoch: 'replacement', sequence: 5 } }),
    batch([answer('译文。旧会话')]),
  ]), ['译', '文', '。'])
})
