'use strict'

// Provider switches and images are structured submissions on a native chat.
// Unlike agent.send it has no agent.wait receipt. Only the journal can prove
// which turn consumed the request, including a queued provider handoff.
const { createHash } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { createLiveText, completedQuestionText, cancellableTurnId } = require('./orca-live-text.cjs')
const { checkedReply } = require('./bot.cjs')
const { readHistory, readTurn } = require('./orca-journal.cjs')
const { validateImages, uploadImages, projectedPrompt, imageMessage } = require('./orca-images.cjs')

const hash = s => createHash('sha256').update(s).digest('hex')
const epochKey = page => hash(JSON.stringify([page.sessionId, page.epoch]))
const message = (text, paths = []) => ({ kind: 'message', role: 'user',
  blocks: [{ type: 'text', text }, ...paths.map(path => ({ type: 'image-ref', path }))] })
// Recovery keeps only a digest of the actual attachments and journal identity.
const imageKey = (page, operationId, paths) => hash(JSON.stringify([page.sessionId, page.epoch, operationId, paths]))
const waiting = page => page.queuedMessages?.some(q => q.state === 'waiting')

async function history(transport, sessionId) {
  let result
  try {
    result = await readHistory(transport.call.bind(transport), sessionId, 200)
  } catch { throw Error('context') }
  const page = result?.page
  if (result?.ok === false || page?.sessionId !== sessionId || page.hasNewer ||
      typeof page.epoch !== 'string' || !page.epoch || !Number.isSafeInteger(page.fence) || page.fence <= 0 ||
      !Array.isArray(page.items) || !page.items.every(row => row?.itemId && row.body) ||
      !Array.isArray(page.submissions) || !page.submissions.every(s => s?.clientMessageId) ||
      !Array.isArray(page.queuedMessages ?? [])) throw Error('context')
  return page
}

function receiptFor(transport, page, body, operationId, target) {
  const { sessionId, fence, epoch } = page
  // The mutation fingerprint includes targetSelection. The submission in
  // history uses the fingerprint of just the message, even after handoff.
  const { payloadFingerprint: fingerprint } =
    transport.optionEnvelope(sessionId, fence, { body }, 'agentSession.send')
  if (!fingerprint) throw Error('unsupported')
  const imagePaths = imageMessage({ body })?.paths
  return { orcaSessionId: sessionId, chat: { sessionId, epoch, fence, operationId, fingerprint, target, imagePaths } }
}

// Failed or stopped turns have no final answer. They may advance the local
// checkpoint only if the journal still proves exclusive ownership.
function interrupted(page, own, prompt, imagePaths) {
  const latest = page.latestTurn
  const ids = ['orca:' + encodeURIComponent(own.clientMessageId), own.providerItemId].filter(Boolean)
  const users = page.items.filter(r => r.body.kind === 'message' && r.body.role === 'user')
    .sort((a, b) => a.sequence - b.sequence || (a.sequenceIndex ?? 0) - (b.sequenceIndex ?? 0))
  const user = users.at(-1)
  const joined = own.answeredInTurn
  if (imagePaths?.length) {
    const sent = imageMessage(user)
    if (!sent || sent.text !== prompt || sent.paths.length !== imagePaths.length ||
        sent.paths.some((path, i) => imagePaths[i] !== path)) return false
  } else if (user?.body.blocks?.length !== 1 || user.body.blocks[0].type !== 'text' ||
      user.body.blocks[0].text !== prompt) return false
  return !!latest.itemId && ids.includes(latest.turn.userItemId) && ids.includes(user?.itemId) &&
    (!joined || (joined.via === 'start' && joined.turnItemId === latest.itemId)) &&
    !user.agentId && !user.parentAgentId && user.producerKind !== 'background' && !user.shortened &&
    !user.textAppend && (!user.turnScope || user.turnScope.turnItemId === latest.itemId) &&
    !users.some(r => r !== user && r.turnScope?.turnItemId === latest.itemId) &&
    !page.submissions.some(s => s !== own && s.answeredInTurn?.turnItemId === latest.itemId)
}

function resultFor(receipt, page, prompt, recovering, previousTurn) {
  const { epoch, operationId, fingerprint, target } = receipt.chat
  if (page.epoch !== epoch) throw Error('context')
  const matches = page.submissions.filter(s =>
    s.clientMessageId === operationId || s.queuedMessageId === operationId)
  const [own] = matches
  if (!matches.length && page.queuedMessages?.some(q =>
    q.messageId === operationId && q.state === 'waiting')) return
  if (matches.length !== 1 || own.payloadFingerprint !== fingerprint) throw Error('context')
  if (target && own.targetSelection && (target.agent !== own.targetSelection.agent ||
      Object.entries(target.options).some(([k, v]) => own.targetSelection.options?.[k] !== v))) {
    throw Error('context')
  }
  if (own.dispatchState === 'pending') return
  if (own.dispatchState !== 'accepted') throw Error('pending')
  const turn = page.latestTurn?.turn
  if (!turn || turn.state === 'running' || page.working || page.actionablePromptIds?.length ||
      (previousTurn && page.latestTurn.itemId === previousTurn)) return
  if (waiting(page) || turn.steered) throw Error('context')
  if (turn.state !== 'completed' || turn.outcome !== 'success') {
    if (recovering && ['completed', 'interrupted'].includes(turn.state) &&
        ['failure', 'cancellation'].includes(turn.outcome) && interrupted(page, own, prompt, receipt.chat.imagePaths)) {
      return { text: '', interrupted: true }
    }
    throw Error('turn')
  }
  const text = completedQuestionText(receipt, prompt, page, true)
  if (!text) throw Error('reply')
  return { text }
}

async function recoverSwitch(transport, chat, prompt) {
  const match = /^switch:([a-zA-Z0-9_-]{1,128}):(?:img([1-4]):)?([a-f0-9]{64})$/.exec(chat.requestId)
  if (!match || hash(prompt) !== chat.promptHash) throw Error('context')
  const page = await history(transport, chat.id)
  const [, operationId, count, key] = match
  let body
  if (count) {
    if (page.queuedMessages?.some(q => q.messageId === operationId && q.state === 'waiting')) throw Error('pending')
    const opener = page.items.find(row => row.itemId === page.latestTurn?.turn?.userItemId)
    const sent = imageMessage(opener)
    if (!sent || sent.text !== prompt || sent.paths.length !== Number(count) ||
        key !== imageKey(page, operationId, sent.paths)) throw Error('context')
    body = message(opener.body.blocks[0].text, sent.paths)
  } else {
    if (key !== epochKey(page)) throw Error('context')
    body = message(prompt)
  }
  const receipt = receiptFor(transport, page, body, operationId)
  const result = resultFor(receipt, page, prompt, true)
  if (!result) throw Error('pending')
  return result
}

async function stop(transport, receipt, prompt) {
  const { sessionId } = receipt.chat
  const page = await history(transport, sessionId)
  const turnId = cancellableTurnId(receipt, prompt, page)
  if (!turnId) return
  const envelope = transport.optionEnvelope(sessionId, page.fence, { turnId }, 'agentSession.cancel')
  await transport.call('agentSession.cancel', { envelope, turnId })
}

async function observe(transport, receipt, previousTurn, { id, prompt, live, signal, emit, blocked }) {
  const controller = new AbortController()
  let liveFailed = false
  const accept = createLiveText(receipt, prompt, delta => {
    if (!signal?.aborted && !controller.signal.aborted) emit?.(delta)
  }, transport.projectTurn === true, tool => {
    if (!signal?.aborted && !controller.signal.aborted) transport.projectTool?.(tool)
  })
  if (live && emit) {
    const lost = () => { if (!controller.signal.aborted) liveFailed = true }
    Promise.resolve().then(() => transport.subscribe(live, id, accept, controller.signal)).then(lost, lost)
  }
  try {
    while (!signal?.aborted) {
      const page = await history(transport, id)
      if (signal?.aborted) break
      const result = resultFor(receipt, page, prompt, false, previousTurn)
      const pending = page.actionablePromptIds?.length && page.items.find(row =>
        page.actionablePromptIds.includes(row.itemId) && row.body.resolution?.state === 'pending' &&
        ['question', 'approval'].includes(row.body.kind))
      await blocked?.(pending ? (pending.body.kind === 'approval' ? 'permission' : 'question') : '',page)
      if (result) return liveFailed ? { ...result, liveFailed } : result
      if (live && liveFailed) accept({ type: 'snapshot', sessionId: id, page })
      try { await delay(live && !liveFailed ? 700 : 300, undefined, { signal }) }
      catch (error) { if (!signal?.aborted) throw error }
    }
    // Keep the checkpoint until the journal confirms the outcome. Never
    // cancel an entire session, a queued message or a different user's turn.
    await stop(transport, receipt, prompt).catch(() => {})
    throw Error('pending')
  } finally {
    controller.abort()
  }
}

async function idleHistory(transport, id) {
  const page = await history(transport, id)
  if (page.working || page.latestTurn?.turn?.state === 'running' ||
      page.actionablePromptIds?.length || waiting(page)) throw Error('pending')
  if (page.latestTurn?.turn?.state === 'unverifiable') throw Error('context')
  return page
}

async function switchHarness(transport, input) {
  const { id, selection, signal, checkpoint, previous, sameAgent } = input
  const images = validateImages(input.images)
  const status = await transport.call('status.get')
  if (!Array.isArray(status?.capabilities) ||
      (!sameAgent && !status.capabilities.includes('agent-session.switch-provider.v2')) ||
      (images.length && !status.capabilities.includes('agent-session.attachments.v1'))) throw Error('unsupported')
  if (sameAgent && images.length) {
    const current = await transport.call('agentSession.options', { sessionId: id })
    if (current.acceptsImages === false) throw Error('image_model')
  }
  const page = await idleHistory(transport, id)
  const paths = await uploadImages(transport, id, images, signal)
  const prompt = projectedPrompt(input.prompt, paths.length)
  if (paths.length) {
    // Uploading can take several round trips. Don't accidentally steer new work.
    const fresh = await idleHistory(transport, id)
    if (fresh.epoch !== page.epoch || fresh.fence !== page.fence ||
        fresh.latestTurn?.itemId !== page.latestTurn?.itemId) throw Error('context')
  }
  const { agent, model, effort } = selection
  const options = { ...(model && { model }), ...(effort && { effort }) }
  const fields = { body: message(input.prompt, paths), ...(!sameAgent && { targetSelection: { agent, options } }) }
  const envelope = transport.optionEnvelope(id, page.fence, fields, 'agentSession.send')
  const operationId = envelope.clientOperationId
  if (typeof operationId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(operationId)) throw Error('unsupported')
  const receipt = receiptFor(transport, page, fields.body, operationId, fields.targetSelection)
  const key = paths.length ? 'img' + paths.length + ':' + imageKey(page, operationId, paths) : epochKey(page)
  const pending = {
    ...previous, id, requestId: 'switch:' + operationId + ':' + key, promptHash: hash(prompt),
  }
  if (signal?.aborted) throw Error('pending')
  let response
  try {
    response = await transport.call('agentSession.send', { envelope, ...fields })
  } catch {
    checkpoint(pending)
    throw Error('send')
  }
  if (response?.ok === false && response.refusal?.code) throw Error('agent_failure')
  checkpoint(pending)
  if (response?.ok !== true || response.value?.clientMessageId !== operationId) throw Error('pending')
  input.control?.prompts?.open(receipt, prompt, () => history(transport,id),
    { previousTurn:page.latestTurn?.itemId })
  try {
    return await observe(transport, receipt, page.latestTurn?.itemId, { ...input, prompt })
  } finally {
    await input.control?.close()
  }
}

// Provider handoffs have no agent.wait receipt. Reconcile a previous handoff
// against the journal AND transcript before allowing a new submission.
async function reconcileSwitch(transport, chat, record) {
  if (!chat?.requestId?.startsWith('switch:')) return chat
  const page = await readTurn(transport.call.bind(transport), chat.id)
  const prompt = page.entries?.findLast(e => e.kind === 'message' && e.role === 'user')?.text
  if (!prompt || hash(prompt) !== chat.promptHash) throw Error('pending')
  const recovered = await recoverSwitch(transport, chat, prompt)
  const reply = checkedReply(page, chat.id, prompt, chat.lastTurn ? chat : null, true, !!recovered.interrupted)
  if (reply.text !== recovered.text) throw Error('context')
  const next = { id: chat.id, lastTurn: reply.lastTurn }
  record(next)
  return next
}

async function submitSwitch(transport, input) {
  const { id, previous, selection } = input
  const switched = await switchHarness(transport, input)
  const prompt = projectedPrompt(input.prompt, input.images?.length ?? 0)
  const page = await readTurn(transport.call.bind(transport), id)
  const reply = checkedReply(page, id, prompt, previous, true)
  if (reply.text !== switched.text || page.agent !== selection.agent) throw Error('reply')
  const { current } = await transport.call('agentSession.options', { sessionId: id })
  if (['model','effort'].some(k => selection[k] && current?.[k] !== selection[k])) throw Error('reply')
  return { ...switched, paperChat: { id, lastTurn: reply.lastTurn } }
}

module.exports = { switchHarness, recoverSwitch, history, reconcileSwitch, submitSwitch }
