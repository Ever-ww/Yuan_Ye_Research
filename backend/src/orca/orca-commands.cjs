'use strict'

// The caller verifies the Bot or project and supplies its saved chat. A page
// must never be able to supply a native session, another skill's path, or RPC.
const { setTimeout: delay } = require('node:timers/promises')
const { confirmChat, checkedReply } = require('./bot.cjs')
const { readTurn } = require('./orca-journal.cjs')
const { ownedTurn, completedQuestionText } = require('./orca-live-text.cjs')
const { history } = require('./orca-switch.cjs')
const allowedName = /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,95}$/u

// The compact RPC acknowledges handover. Its user row arrives before the
// provider finishes, normally with a status marker and no assistant message.
// Bind the next YY checkpoint only to the exact command, never the latest row.
async function finishCompact(transport, chat, agent, before, envelope, instructions, deadline, checkpoint) {
  const { clientOperationId: operationId, payloadFingerprint: fingerprint } = envelope
  const id = chat.id
  const prompt = instructions ? '/compact ' + instructions : '/compact'
  const receipt = { orcaSessionId: id, chat: { sessionId: id, epoch: before.epoch, operationId, fingerprint } }
  let observed = false
  while (Date.now() < deadline) {
    const page = await history(transport, id)
    if (page.epoch !== before.epoch || page.actionablePromptIds?.length ||
        page.queuedMessages?.some(row => row.state === 'waiting')) throw Error('context')
    const own = page.submissions.filter(s => s.clientMessageId === operationId || s.queuedMessageId === operationId)
    const latest = page.latestTurn
    if (!observed && !own.length && !page.working && latest?.itemId === before.latestTurn?.itemId) {
      // Legacy hosts can leave the transcript completely unchanged.
      await confirmChat(transport.call, chat, true)
      return
    }
    if (own.length !== 1 || own[0].clientMessageId !== operationId ||
        own[0].payloadFingerprint !== fingerprint || !['pending', 'accepted'].includes(own[0].dispatchState))
      throw Error('context')
    observed = true
    const turn = latest?.turn
    if (own[0].dispatchState === 'pending' || turn?.state === 'running' || page.working) {
      await delay(400)
      continue
    }
    const opener = page.items.find(row => row.itemId === turn?.userItemId)
    if (turn?.turnId !== 'compact:' + operationId || latest.itemId === before.latestTurn?.itemId ||
        turn.state !== 'completed' || turn.steered || turn.outcome !== 'success' ||
        opener?.body.command?.name !== 'compact' || opener.body.command.idle ||
        (opener.body.command.instructions ?? '') !== (instructions ?? '') ||
        !ownedTurn(receipt, prompt, page)) throw Error('context')
    const read = await readTurn(transport.call, id)
    if (read.agent !== agent || read.state === 'working' || read.orcaSessionId !== id) throw Error('context')
    const reply = checkedReply(read, id, prompt, chat, true, true)
    if (reply.text !== (completedQuestionText(receipt, prompt, page) ?? '')) throw Error('context')
    await checkpoint({ id, lastTurn: reply.lastTurn })
    return
  }
  throw Error('pending')
}

async function sessionCommands(transport, chat, agent, command, instructions, checkpoint) {
  if (!chat?.id || !chat.lastTurn || chat.requestId) {
    if (command) throw Error('no_session')
    return { commands: [] }
  }
  const { call } = transport
  const sessionId = chat.id
  const state = await call('agent.read', { id: sessionId, limit: 1 })
  if (state.orcaSessionId && state.orcaSessionId !== sessionId) throw Error('context')
  if (state.agent !== agent) {
    if (command) throw Error('command_unavailable')
    return { commands: [] }
  }
  const options = await call('agentSession.options', { sessionId })
  const compact = options.conversationCommands?.includes('compact')
  const interaction = ['plan', 'default'].includes(options.current?.interactionMode)
  if (!command) {
    const result = await call('agentSession.commands', { sessionId }).catch(() => ({}))
    const commands = []
    if (compact) commands.push({ name: 'compact', description: '压缩当前对话上下文' })
    if (interaction) {
      commands.push({ name: 'plan', description: '下轮使用计划模式' })
      commands.push({ name: 'default', description: '恢复默认执行模式' })
    }
    for (const row of result.commands ?? []) {
      if (!row || row.kind !== 'command' || row.unavailableReason ||
          typeof row.name !== 'string' || !allowedName.test(row.name) ||
          /^(compact|clear|plan|default|new|mcp|日记|yy-agent-diary)$/i.test(row.name)) continue
      const description = [row.argumentHint, row.description].filter(s => typeof s === 'string')
        .join(' · ').replace(/[\u0000-\u001f]/g, ' ').slice(0, 180)
      commands.push({ name: row.name, description: description || '当前智能体命令' })
      if (commands.length >= 128) break
    }
    return { commands }
  }

  if (command === 'compact' ? !compact || typeof checkpoint !== 'function' || (instructions && !options.compactInstructions)
    : !interaction || !['plan', 'default'].includes(command) || instructions) throw Error('command_unavailable')
  await confirmChat(call, chat, true)
  const page = await history(transport, sessionId)
  if (page.working || page.latestTurn?.turn?.state === 'running' || page.actionablePromptIds?.length ||
      page.queuedMessages?.some(row => row.state === 'waiting')) throw Error('pending')
  const method = command === 'compact' ? 'agentSession.conversationCommand' : 'agentSession.setOption'
  const fields = command === 'compact' ? { command, ...(instructions && { instructions }) }
    : { key: 'interactionMode', value: command }
  const envelope = transport.optionEnvelope(sessionId, page.fence, fields, method)
  // A compaction may perform a real model turn. Never retry an uncertain mutation.
  const deadline = Date.now() + 195000
  const reply = await call(method, { envelope, ...fields }, { timeoutMs: 195000 }).catch(() => null)
  if (reply?.ok === false) throw Error('command_unavailable')
  const result = reply?.value
  if (!reply?.ok || (command === 'compact' ? result?.state !== 'completed' || result.command !== command ||
      result.error || result.queued || result.replacementSessionId && result.replacementSessionId !== sessionId
    : result?.options?.interactionMode !== command)) throw Error('command_unknown')
  if (command === 'compact') {
    try { await finishCompact(transport, chat, agent, page, envelope, instructions, deadline, checkpoint) }
    catch { throw Error('command_unknown') }
  }
  return { ok: true }
}

module.exports = { sessionCommands }
