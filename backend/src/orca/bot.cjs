'use strict'

// YY's local Orca transport and turn verification. The caller supplies the
// fixed Bot identity, session destination and any text-only session policy.
const { dirname, join } = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const liveStream = require('./orca-live.cjs')
const { readTurn, readHistory } = require('./orca-journal.cjs')
const { createLiveText, cancellableTurnId, completedQuestionText } = require('./orca-live-text.cjs')

class BotError extends Error {}
function check(condition, reason = 'protocol') {
  if (!condition) throw new BotError(reason)
}

// A session may also be edited in Orca between CLI calls. Continue only
// when the last turn matches the checkpoint from the previous request.
function tail(page, id, continuing, allowTools, allowInterrupted = false) {
  const { entries, limited, orcaSessionId } = page
  check(Array.isArray(entries) && (!orcaSessionId || orcaSessionId === id), 'reply')
  const start = entries.findLastIndex(e => e.kind === 'message' && e.role === 'user')
  check(start >= 0 && (continuing || (!limited && start === 0)), 'reply')
  const turn = entries.slice(start)
  const answer = turn.at(-1)
  if (!allowTools) check(turn.every(e => e.kind === 'message' && !e.shortened && !e.tools?.length), 'reply')
  const prompt = turn[0].text
  check(!turn[0].shortened && !turn[0].pending && typeof prompt === 'string', 'reply')
  // A native Q&A Bot can use tools. Only the final assistant text is an
  // answer. An interrupted request may leave just the user's question.
  const assistant = answer?.kind === 'message' && answer.role === 'assistant'
  if (assistant) check(!answer.shortened && !answer.pending && typeof answer.text === 'string', 'reply')
  const text = assistant ? answer.text : ''
  check(text.trim() || (allowTools && allowInterrupted), 'reply')
  const lastTurn = createHash('sha256').update(JSON.stringify([prompt, text])).digest('hex')
  return { prompt, text: text.trim(), lastTurn, start }
}

const promptHash = text => createHash('sha256').update(text).digest('hex')

function checkReceipt(done, id, requestId) {
  check(done.status !== 'timed_out', 'timeout')
  check(done.status === 'done' && done.outcome === 'success' && done.turn !== 'shared' &&
    (!done.orcaSessionId || done.orcaSessionId === id) && (!done.requestId || done.requestId === requestId), 'turn')
}

// agent.read and agent.send use the root ID. Only the receipt can bind a
// different structured chat for history, including after restarting the worker.
function historySession(saved, reported) {
  const value = reported ?? saved
  if (value === undefined) return
  check(typeof value === 'string' && value.trim() && value.length <= 256 && !/[\p{C}\p{Z}]/u.test(value) &&
    (saved === undefined || saved === value), 'context')
  return value
}

async function confirmChat(call, chat, allowTools, recoverOnly = false) {
  // An interrupted worker may have the receipt but not the verified final
  // answer. Resolve the existing operation without resending the old passage.
  let interrupted = false
  let sessionId = allowTools ? historySession(chat.chatSessionId) : undefined
  if (recoverOnly) check(chat.requestId && chat.promptHash, 'context')
  if (chat.requestId) {
    try {
      const done = await call('agent.wait', { requestId: chat.requestId, timeoutMs: 1500 }, { timeoutMs: 3500 })
      interrupted = !recoverOnly && allowTools && done.status === 'done' && done.turn === 'own' &&
        ['failure', 'cancellation'].includes(done.outcome) &&
        done.orcaSessionId === chat.id && done.requestId === chat.requestId
      if (!interrupted) checkReceipt(done, chat.id, chat.requestId)
      if (recoverOnly) check(done.orcaSessionId === chat.id && done.requestId === chat.requestId, 'context')
      if (allowTools && done.orcaSessionId === chat.id && done.requestId === chat.requestId) {
        sessionId = historySession(sessionId, done.chat?.sessionId)
      }
    } catch {
      throw new BotError('pending')
    }
  }
  try {
    const page = await readTurn(call, chat.id, allowTools, sessionId)
    check(page.state !== 'working', 'context')
    if (!chat.lastTurn && !chat.requestId) {
      check(!page.limited && page.entries?.length === 0 &&
        (!page.orcaSessionId || page.orcaSessionId === chat.id), 'context')
      return null
    }
    const reply = tail(page, chat.id, true, allowTools, !chat.requestId || interrupted)
    if (chat.requestId) {
      check(promptHash(reply.prompt) === chat.promptHash, 'context')
      const prior = chat.lastTurn ? chat : null
      checkedReply(page, chat.id, reply.prompt, prior, allowTools, interrupted)
      // A saved receipt has no structured operation fingerprint. Never present
      // an earlier answer to an identical question as the recovered result.
      if (recoverOnly && prior) {
        const previous = page.entries.slice(0, reply.start).findLast(row =>
          row.kind === 'message' && row.role === 'user')
        check(previous && previous.text !== reply.prompt, 'context')
      }
    } else check(reply.lastTurn === chat.lastTurn, 'context')
    if (sessionId && sessionId !== chat.id) reply.chatSessionId = sessionId
    return reply
  } catch {
    throw new BotError('context')
  }
}

// Older hosts can omit the model. A reported conflict, including a provider
// fallback or an edited chat, must not silently redirect the next turn.
function checkModel(options, expected) {
  if (expected === 'default') return
  check(!options?.model || options.model === expected, 'changed')
  check(!options?.fallbackModel || options.fallbackModel === expected, 'changed')
}

function checkedReply(page, id, prompt, prior, allowTools, interrupted = false) {
  const reply = tail(page, id, !!prior, allowTools, interrupted)
  check(reply.prompt === prompt, 'reply')
  if (prior && reply.start > 0) {
    // A turn could have been inserted between the preflight read and our send.
    const entries = page.entries.slice(0, reply.start)
    if (entries.some(e => e.role === 'user' && e.kind === 'message')) {
      check(tail({ entries }, id, true, allowTools, true).lastTurn === prior.lastTurn, 'reply')
    }
  }
  return reply
}

// Compatibility mode for a user who hasn't connected the live viewer.
async function pollSnapshots(call, waiting, id, prompt, prior, emit, allowTools) {
  let preview = ''
  const tick = Symbol()
  for (;;) {
    const done = await Promise.race([waiting, delay(200, tick)])
    if (done !== tick) return done
    const current = call('agent.read', { id, limit: 12 }, { timeoutMs: 1800 })
      .then(page => ({ page }), () => ({ page: null }))
    const frame = await Promise.race([waiting, current])
    if (!Object.hasOwn(frame, 'page')) return frame
    let next
    try {
      if (!frame.page) continue
      const reply = checkedReply(frame.page, id, prompt, prior, allowTools)
      if (frame.page.entries.length !== reply.start + 2) continue
      next = reply.text
    } catch {
      // A pending or not yet materialized message has nothing to preview.
      continue
    }
    if (next.length > preview.length && next.startsWith(preview)) {
      emit(next.slice(preview.length))
      preview = next
    }
  }
}

function waitForTurn(transport, receipt, prompt, allowTools, signal, control) {
  const timeoutMs = allowTools ? 180000 : 42000
  const waiting = transport.call('agent.wait', { requestId: receipt.requestId, timeoutMs }, { timeoutMs: timeoutMs + 5000 })
  if (!allowTools || !signal) return waiting

  // Leave the pending receipt intact even when Orca cannot confirm a named
  // stop. The next request will have to reconcile it before dispatching.
  let stop
  const stopped = new Promise((_, reject) => {
    stop = () => {
      const finish = () => reject(new BotError('pending'))
      const cancel = control?.stop() ?? stopQuestion(transport, receipt, prompt)
      cancel.then(finish, finish)
    }
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
  })
  return Promise.race([waiting, stopped]).finally(() => {
    signal.removeEventListener('abort', stop)
    // A Stop while agent.send is in flight can end the project's observation
    // loop immediately. Keep the bridge alive for its scoped cancellation RPC.
    if (transport.projectTurn === true && signal.aborted) return stopped
  })
}

async function waitForReply(transport, receipt, prompt, prior, live, emit, repeated, allowTools, signal, control) {
  const { call } = transport
  const { orcaSessionId, chat } = receipt
  const waiting = waitForTurn(transport, receipt, prompt, allowTools, signal, control)
  if (!emit) return { done: await waiting }
  const ordinary = () => repeated ? waiting : pollSnapshots(call, waiting, orcaSessionId, prompt, prior, emit, allowTools)
  if (!live) return { done: await ordinary() }

  const controller = new AbortController()
  const lost = Symbol()
  let received = false
  const accept = createLiveText(receipt, prompt, delta => {
    if (controller.signal.aborted) return
    received = true
    emit(delta)
  }, transport.projectTurn === true, tool => {
    if (!controller.signal.aborted && !signal?.aborted) transport.projectTool?.(tool)
  })
  try {
    const stream = Promise.resolve().then(() => {
      check(chat?.sessionId, 'reply')
      return transport.subscribe(live, chat.sessionId, accept, controller.signal)
    }).then(() => lost, () => lost)
    const done = await Promise.race([waiting, stream])
    if (done !== lost) return { done }
    // Do not duplicate a partial reply, retry a paid message or treat the end
    // of a subscription as a successful turn.
    return {
      done: await (received ? waiting : ordinary()),
      liveFailed: true,
    }
  } finally {
    controller.abort()
  }
}

// Identical selections have identical prompts. Check the structured operation
// behind the latest answer instead of putting a nonce in the user's chat.
async function confirmRepeat(call, receipt, prompt, reply, allowTools, projectTurn) {
  const sessionId = receipt.chat?.sessionId
  check(sessionId && reply.start > 0, 'reply')
  const { page } = await readHistory(call, sessionId, allowTools ? 100 : 32)
  if (allowTools) {
    check(completedQuestionText(receipt, prompt, page, projectTurn) === reply.text, 'reply')
    return
  }
  let matched = ''
  const verify = createLiveText(receipt, prompt, delta => { matched += delta })
  verify({ type: 'snapshot', sessionId, page })
  check(matched.trim() === reply.text, 'reply')
}

async function stopQuestion({ call, optionEnvelope }, receipt, prompt) {
  const sessionId = receipt.chat?.sessionId
  // The receipt can name a concrete structured chat under an Orca session root.
  if (!sessionId) return
  const { page } = await readHistory(call, sessionId, 64)
  const turnId = cancellableTurnId(receipt, prompt, page)
  if (!turnId) return
  const envelope = optionEnvelope(sessionId, page.fence, { turnId }, 'agentSession.cancel')
  await call('agentSession.cancel', { envelope, turnId })
}

// Update this chat only. Never write global Bot defaults or permission settings.
async function configureChat(transport, sessionId, selection, signal, initial) {
  const { call, optionEnvelope } = transport
  try {
    let { current } = initial ?? await call('agentSession.options', { sessionId })
    for (const key of ['model', 'effort']) {
      const value = selection[key]
      if (!value || current?.[key] === value) continue
      const { page } = await call('agentSession.history', { sessionId, direction: 'tail', limit: 1 })
      if (page?.sessionId !== sessionId || !Number.isSafeInteger(page.fence) || page.fence <= 0) throw Error()
      const fields = { key, value }
      const envelope = optionEnvelope(sessionId, page.fence, fields)
      signal?.throwIfAborted()
      const result = await call('agentSession.setOption', { envelope, ...fields })
      if (!result?.ok || result.value?.options?.[key] !== value) throw Error()
      current = result.value.options
    }
    if (selection.model && current?.model !== selection.model) throw Error()
  } catch { throw Error('selection') }
}

async function submit(transport, id, input, { emit, checkpoint, signal, control, prepareTextSession } = {}) {
  const { instruction, text, live } = input
  const { call } = transport
  // Text-only requests reject tool use and accept a single plain answer.
  const allowTools = !prepareTextSession
  check(typeof id === 'string' && id.length > 0, 'chat')
  const previous = input.paperChat ? await confirmChat(call, input.paperChat, allowTools) : null
  const prior = previous ? { id, lastTurn: previous.lastTurn } : null
  if (previous?.chatSessionId) prior.chatSessionId = previous.chatSessionId
  if (input.paperChat?.requestId) checkpoint?.(prior)
  let steering
  if (allowTools) {
    // The native Bot owns its permission, reasoning and model choices.
    const options = await call('agentSession.options', { sessionId: id })
    checkModel({ model: options.current?.model }, input.model)
    steering = options.steering
  } else await prepareTextSession(transport, id, input.model)
  const prompt = (allowTools && input.commandText) || instruction + '\n\n' + text.trim()
  const repeated = previous?.prompt === prompt
  signal?.throwIfAborted()
  const sent = await call('agent.send', { id, text: prompt })
  check(sent.status === 'accepted' && sent.receipt?.orcaSessionId === id && sent.receipt.requestId, 'send')
  const { requestId } = sent.receipt
  const pending = { id, ...prior, requestId, promptHash: promptHash(prompt) }
  const sessionId = allowTools ? sent.receipt.chat?.sessionId ?? prior?.chatSessionId : undefined
  if (sessionId && sessionId !== id && !prior?.chatSessionId) pending.chatSessionId = sessionId
  checkpoint?.(pending)
  historySession(prior?.chatSessionId, sessionId)
  control?.open(sent.receipt, prompt, prior, steering)
  let result
  try {
    result = await waitForReply(
      transport, sent.receipt, prompt, prior, live, emit, repeated, allowTools, signal, control,
    )
  } finally {
    if (control) await control.close()
  }
  const { done, liveFailed } = result
  // Only a turn controller can supply a verifier for a deliberately shared turn.
  let reply = await control?.verifiedReply(done)
  if (!reply) {
    checkReceipt(done, id, requestId)
    const page = await readTurn(call, id, allowTools, sessionId).catch(error => {
      if (['context', 'reply'].includes(error?.message)) throw new BotError(error.message)
      throw error
    })
    check(page.state !== 'working', 'pending')
    const empty = transport.projectTurn === true && done.turn === 'own' && page.emptyReply === true
    reply = checkedReply(page, id, prompt, prior, allowTools, empty)
    if (repeated) await confirmRepeat(call, sent.receipt, prompt, reply, allowTools, transport.projectTurn === true)
  }
  const response = { text: reply.text }
  if (transport.projectTurn === true && !reply.text) response.emptyReply = true
  if (input.paperChat !== undefined) {
    response.paperChat = { id, lastTurn: reply.lastTurn }
    if (sessionId && sessionId !== id) response.paperChat.chatSessionId = sessionId
  }
  if (liveFailed) response.liveFailed = true
  return response
}

function creationFields(fields, choices, name) {
  const safe = (value, length) => typeof value === 'string' && value.trim() && value.length <= length && !value.includes('\0')
  if (!safe(fields?.purpose, 1000)) return
  const { agent, model, effort, permissionMode } = fields
  const target = choices.agents.find(item => item.id === (agent ?? choices.defaultAgent))
  if (!target || (!agent && (model || effort || permissionMode))) return
  if (permissionMode && !target.permissions.includes(permissionMode)) return
  if (model && !safe(model, 512)) return
  if (effort && !target.models.find(item => item.id === model)?.efforts.some(item => item.id === effort)) return
  return {
    name, seed: { purpose: fields.purpose.trim() }, agent: target.id,
    ...(model ? { launch: { model, ...(effort ? { options: { effort } } : {}) } } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  }
}

// The role name comes from the plugin entry point, never from the form.
async function createBot(transport, input, name, signal) {
  if (input.confirm !== true || !input.fields || input.live) return { state: 'rejected' }
  signal?.throwIfAborted()
  const creation = creationFields(input.fields, await transport.creationOptions(), name)
  if (!creation) return { state: 'rejected' }
  const { botsEnabled, bots } = await transport.call('bots.list')
  if (!botsEnabled || !Array.isArray(bots)) return { state: 'unavailable' }
  if (bots.some(b => b.name === name && b.hostId === 'local')) return { state: 'existing' }
  signal?.throwIfAborted()
  return transport.createBot(creation)
}

async function connection(transport, { op, live }) {
  check(op === 'connect' || op === 'disconnect')
  try {
    return op === 'connect' ? await transport.connect() : await liveStream.disconnect(transport.call, live)
  } catch {
    throw new BotError('live-' + op)
  }
}

function runtime(launcher, expectedName) {
  const cli = join(dirname(launcher), '..', 'app.asar.unpacked', 'out', 'cli')
  const { RuntimeClient } = require(join(cli, 'runtime/client.js'))
  // Explicit nulls select the local runtime, ignoring ambient remote settings.
  const client = new RuntimeClient(undefined, 10000, null, null, launcher)
  // Use the installed CLI's own feature gates and replay-safe launch identity.
  async function launchProject(target, launch, capabilities) {
    const { callAgentLaunch } = require(join(cli, 'agents/agent-launch-request.js'))
    const request = { target, presentation: 'background' }
    const response = await callAgentLaunch(client, launch, request, capabilities, [])
    return response.result
  }
  return {
    launchProject,
    creationOptions() {
      return require('./orca-bot-options.cjs').creationOptions(this.call, cli)
    },
    createBot(creation) {
      return liveStream.createOnce(this.call, liveStream.loadProtocol(cli), creation, expectedName)
    },
    connect() {
      return liveStream.connect(this.call, liveStream.loadProtocol(cli))
    },
    subscribe(live, sessionId, accept, signal) {
      return liveStream.listen(liveStream.loadProtocol(cli), live, sessionId, accept, signal)
    },
    optionEnvelope(sessionId, expectedRuntimeFence, fields, method = 'agentSession.setOption') {
      const operations = require(join(cli, '..', 'shared/agent-session/lifecycle/operations/structured-agent-session-mutation.js'))
      return {
        sessionId, expectedRuntimeFence,
        clientOperationId: operations.createStructuredAgentSessionOperationId(randomUUID),
        payloadFingerprint: operations.structuredAgentSessionPayloadFingerprint({
          method, sessionId, fields,
        }),
      }
    },
    async call(method, params, options) {
      const response = await client.call(method, params, options)
      check(response?.ok && response.result)
      return response.result
    },
    async launch(folder, capabilities, agent) {
      // Orca seeds new structured chats from the selected agent's model and option defaults.
      // Supplying explicit sessionOptions here would override the user's launch settings.
      const target = { kind: 'existing', worktree: 'path:' + folder }
      return (await launchProject(target, { agent, surface: 'chat' }, capabilities)).outcome
    },
  }
}

module.exports = {
  BotError, check, checkModel, runtime, connection, createBot, submit, confirmChat, configureChat, checkedReply,
}
