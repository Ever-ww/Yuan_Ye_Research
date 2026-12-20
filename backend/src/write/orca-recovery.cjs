'use strict'

const { createHash } = require('node:crypto')
const { checkedReply } = require('../orca/bot.cjs')
const { recoverSteer } = require('./orca-steer.cjs')
const { recoverSwitch } = require('./orca-switch.cjs')
const { confirmProjectChat } = require('./orca-workspace.cjs')
const { observeProject: observeWriter, read, waitForReceipt } = require('../orca/project-observer.cjs')

const hash = value => createHash('sha256').update(value).digest('hex')
const validId = value => typeof value === 'string' && value.trim() && value.length <= 256 && !/[\x00-\x1f]/.test(value)
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
function details(prompt, user, answer) {
  const data = {}
  try {
    const index = prompt.lastIndexOf('\n')
    const instruction = index >= 0 && JSON.parse(prompt.slice(index + 1))?.['用户需求']
    if (typeof instruction === 'string' && instruction.trim()) data.userInstruction = instruction
  } catch { /* Earlier writers may not have used the current JSON envelope. */ }
  for (const [key, value] of [['startedAt', user.createdAt], ['finishedAt', answer.createdAt]]) {
    if ((Number.isSafeInteger(value) && value >= 1e12) ||
        (typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value)))) {
      data[key] = value
    }
  }
  return data
}

async function recoverWriter(transport, input, signal) {
  const { botId, paperChat: chat, instruction, text, selection } = input
  if (!validId(botId) || !validId(chat?.id) || !validId(chat.requestId) || !digest(chat.promptHash) ||
      (chat.lastTurn !== undefined && !digest(chat.lastTurn))) throw Error('context')
  signal?.throwIfAborted()
  const { id, requestId } = chat
  const { bots } = await read(transport, 'bots.list')
  const local = bots?.filter(b => b.hostId === 'local' && b.name === '小编')
  if (local?.length !== 1 || local[0].id !== botId) throw Error('changed')
  if (input.cwd !== undefined) {
    await confirmProjectChat((method, params) => read(transport, method, params), input.cwd, id, signal)
    transport = observeWriter(transport, signal)
  } else {
    const { chats } = await read(transport, 'bots.chats', { botId, all: true })
    if (!chats?.some(c => c.id === id && c.home === false)) throw Error('context')
  }

  const switched = requestId.startsWith('switch:')
  const steered = /^steer:(\d+):(.+)$/.exec(requestId)
  if (requestId.startsWith('steer:') && (!steered || +steered[1] < 2 || +steered[1] > 100)) throw Error('steer')
  const done = switched ? null : await waitForReceipt(transport, id, steered?.[2] ?? requestId, signal, true)
  if (done && done.turn !== (steered ? 'shared' : 'own')) throw Error('turn')
  signal?.throwIfAborted()
  const page = await read(transport, 'agent.read', { id, limit: 100 })
  if (page.state === 'working') throw Error('pending')
  if (!Array.isArray(page.entries) || (page.orcaSessionId && page.orcaSessionId !== id)) throw Error('context')
  const users = page.entries.filter(row => row.kind === 'message' && row.role === 'user')
  const count = steered ? Number(steered[1]) : 1
  const user = users.at(-count)
  const prompt = user?.text
  const imageCount = Number(/^switch:[^:]+:img([1-4]):/.exec(requestId)?.[1] ?? 0)
  const suffix = '\n[image]'.repeat(imageCount)
  if (typeof prompt !== 'string' || !prompt || user.shortened ||
      (!steered && hash(prompt) !== chat.promptHash)) throw Error('context')
  if (instruction !== undefined || text !== undefined) {
    if (typeof instruction !== 'string' || typeof text !== 'string' ||
        prompt !== (input.commandText || instruction + '\n\n' + text.trim()) + suffix) throw Error('context')
  }
  // The persisted receipt does not include the structured operation needed
  // to disambiguate repeated prompts. Do not substitute an earlier answer.
  const prior = users.at(-count - 1)
  if (chat.lastTurn && (!prior || prior.text === prompt)) throw Error('context')
  const answer = page.entries.at(-1)
  let reply, additions
  if (steered) {
    // Reuse the exact same checked group and latest-pair verifier. Feed both
    // immutable reads from this attempt so a racing user cannot mix snapshots.
    const verified = await recoverSteer({ call: async method => {
      if (method === 'agent.wait') return done
      if (method === 'agent.read') return page
      throw Error('steer')
    } }, chat, () => {})
    reply = { text: answer.text.trim(), lastTurn: verified.lastTurn }
    // The group digest above covers the exact order and full text of every
    // appended instruction. Never expose an unverified history row.
    const prefix = '补充要求：'
    additions = users.slice(1 - count).map(row => {
      if (!row.text.startsWith(prefix) || !row.text.slice(prefix.length).trim()) throw Error('steer')
      return row.text.slice(prefix.length)
    })
  } else {
    if (switched) {
      const proof = await recoverSwitch(transport, chat, prompt)
      if (proof.interrupted) throw Error('agent_failure')
      if (proof.text !== answer?.text?.trim()) throw Error('reply')
      if (selection) {
        if (page.agent !== selection.agent) throw Error('context')
        const { current } = await read(transport, 'agentSession.options', { sessionId: id })
        if (['model','effort'].some(k => selection[k] && current?.[k] !== selection[k])) throw Error('context')
      }
    }
    const empty = input.cwd !== undefined && done?.turn === 'own' && page.emptyReply === true
    reply = checkedReply(page, id, prompt, chat.lastTurn ? chat : null, true, empty)
  }
  return { text: reply.text, paperChat: { id, lastTurn: reply.lastTurn },
    ...details(imageCount ? prompt.slice(0, -suffix.length) : prompt, user, answer),
    ...(additions && { additions }), ...(!reply.text && { emptyReply:true }) }
}

module.exports = { observeWriter, recoverWriter }
