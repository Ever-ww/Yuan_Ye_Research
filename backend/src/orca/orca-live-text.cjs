'use strict'

const { imageMessage } = require('./orca-images.cjs')

const nonempty = value => typeof value === 'string' && value.length > 0
const isUser = row => row.body.kind === 'message' && row.body.role === 'user'
const turnOf = row => row.body.kind === 'turn' ? row.body : row.body.turnLifecycle
const isPrimary = row => !row.agentId && !row.parentAgentId &&
  row.producerKind !== 'background' && row.body.role !== 'reasoning'

function messageText(row, previous, imagePaths) {
  if (isUser(row) && imagePaths?.length) {
    const message = imageMessage(row)
    if (!message || message.paths.length !== imagePaths.length ||
        message.paths.some((path, index) => path !== imagePaths[index])) return null
    return message.text
  }
  const { blocks } = row.body
  if (row.shortened || !Array.isArray(blocks) ||
    !blocks.every(b => b?.type === 'text' && typeof b.text === 'string')) return null
  if (!Object.hasOwn(row, 'textAppend')) return blocks.map(b => b.text).join('\n')

  // An append carries an empty text block. Its offset counts JS UTF-16 units
  // in the previous untrimmed value, even when revision and cursor did not move.
  const delta = row.textAppend
  if (blocks.length !== 1 || blocks[0].text !== '' || typeof delta?.text !== 'string' ||
    typeof previous?.text !== 'string' || previous.text.length !== delta.from ||
    previous.body.role !== row.body.role ||
    previous.turnScope?.turnItemId !== row.turnScope?.turnItemId) return null
  return previous.text + delta.text
}

function matchingTurn(rows, submission, latest, prompt, joinedTurns) {
  const ordered = [...rows.values()].sort((a, b) =>
    a.sequence - b.sequence || (a.sequenceIndex ?? 0) - (b.sequenceIndex ?? 0))
  const start = ordered.findLastIndex(isUser)
  const user = ordered[start]
  if (!user || user.text !== prompt) return

  // Some hosts still project a turn as a status row with turnLifecycle.
  if (!latest) {
    const row = ordered.findLast(turnOf)
    if (row) latest = { itemId: row.itemId, turn: turnOf(row) }
  }
  const turn = latest?.turn
  if (!nonempty(latest?.itemId) || !['running', 'completed'].includes(turn?.state)) return
  const turnId = latest.itemId
  const joined = submission.answeredInTurn
  if (joined && (joined.via !== 'start' || joined.turnItemId !== turnId)) return
  const ids = ['orca:' + encodeURIComponent(submission.clientMessageId)]
  if (nonempty(submission.providerItemId)) ids.push(submission.providerItemId)
  if (!ids.includes(user.itemId) || (turn.userItemId ? !ids.includes(turn.userItemId) : !joined)) return
  if (user.turnScope?.kind === 'turn' && user.turnScope.turnItemId !== turnId) return
  if (joinedTurns.has(turnId) ||
    ordered.some(r => isUser(r) && r !== user && r.turnScope?.turnItemId === turnId)) return

  return { latest, replies: ordered.slice(start + 1) }
}

function liveAnswer(rows, submission, latest, prompt, joinedTurns, projectTurn, projectTool) {
  const match = matchingTurn(rows, submission, latest, prompt, joinedTurns)
  if (!match) return
  const { replies, latest: { itemId: turnId } } = match
  if (projectTurn) {
    // Project agents may send progress, run tools, then stream a new message.
    // Include only scoped text from the primary agent. A mixed tool block,
    // question, approval or unscoped legacy row never enters the preview.
    const scoped = replies.filter(row => row.turnScope?.kind === 'turn' &&
      row.turnScope.turnItemId === turnId)
    if (projectTool && submission.dispatchState === 'accepted') {
      for (const row of scoped) if (['tool-call','diff'].includes(row.body.kind)) projectTool(row)
    }
    const messages = scoped.filter(row => row.body.kind === 'message' &&
      row.body.role === 'assistant' && row.text)
    return { itemId: turnId, text: messages.map(row => row.text).join('\n\n') }
  }
  if (replies.some(r => ['tool-call', 'approval', 'question'].includes(r.body.kind))) return
  const answers = replies.filter(r => r.body.kind === 'message' && r.body.role === 'assistant')
  // A legacy row without scope is safe only if there is no competing turn or answer.
  if (answers.length === 1 && answers[0].turnScope === undefined &&
    !replies.some(r => turnOf(r) && r.itemId !== turnId)) return answers[0]
  return answers.find(r => r.turnScope?.kind === 'turn' && r.turnScope.turnItemId === turnId)
}

// A history snapshot must prove an accepted, independent submission before
// we can use it to stop a question or verify an identical follow-up.
function ownedTurn(receipt, prompt, page) {
  const chat = receipt?.chat
  if (!chat || ![chat.sessionId, chat.operationId, chat.fingerprint, chat.epoch, prompt].every(nonempty) ||
    !nonempty(receipt.orcaSessionId) || page?.sessionId !== chat.sessionId ||
    page.epoch !== chat.epoch || !Array.isArray(page.items) || !Array.isArray(page.submissions) ||
    !page.items.every(row => nonempty(row?.itemId) && row.body) || !page.submissions.every(Boolean)) return
  const own = page.submissions.filter(s => s.queuedMessageId === chat.operationId || s.clientMessageId === chat.operationId)
  const [submission] = own
  if (own.length !== 1 || !nonempty(submission?.clientMessageId) || submission.dispatchState !== 'accepted' ||
    !submission.clientMessageId.isWellFormed() || submission.payloadFingerprint !== chat.fingerprint) return
  // An opener often has no answeredInTurn. In that case matchingTurn must
  // prove the opening userItemId directly. A joined/steered send never owns it.
  const other = new Set(page.submissions.filter(s => s !== submission).map(s => s.answeredInTurn?.turnItemId))
  const rows = page.items.map(row => ({ ...row, text: isUser(row) && isPrimary(row)
    ? messageText(row, undefined, chat.imagePaths) : null }))
  return matchingTurn(rows, submission, page.latestTurn, prompt, other)
}

// A completed question may include tools and several assistant messages.
// Verify the final primary answer only. Never fall back to a progress report.
function completedQuestionText(receipt, prompt, page, projectTurn = false) {
  const match = ownedTurn(receipt, prompt, page)
  if (match?.latest.turn.state !== 'completed') return
  const { replies, latest: { itemId: turnId } } = match
  const primary = replies.filter(isPrimary)
  let last = primary.findLast(r => ['message', 'tool-call', 'approval', 'question'].includes(r.body.kind))
  if (projectTurn && match.latest.turn.outcome === 'success' && !page.working &&
      !page.actionablePromptIds?.length && last?.body.kind === 'tool-call' &&
      ['completed','failed'].includes(last.body.state) && last.turnScope?.turnItemId === turnId) {
    last = primary.findLast(r => r.body.kind === 'message' && r.body.role === 'assistant' &&
      r.turnScope?.kind === 'turn' && r.turnScope.turnItemId === turnId)
  }
  if (last?.body.kind !== 'message' || last.body.role !== 'assistant') return
  if (last.turnScope === undefined) {
    if (primary.some(r => (turnOf(r) && r.itemId !== turnId) ||
      (r !== last && r.body.kind === 'message' && r.body.role === 'assistant'))) return
  } else if (last.turnScope?.kind !== 'turn' || last.turnScope.turnItemId !== turnId) return
  const text = messageText(last)
  if (text?.isWellFormed()) return text.trim()
}

// Missing ownership evidence must never turn into a session-wide interrupt.
function cancellableTurnId(receipt, prompt, page) {
  if (!Number.isSafeInteger(page?.fence) || page.fence <= 0) return
  const turn = ownedTurn(receipt, prompt, page)?.latest.turn
  if (turn?.state === 'running' && nonempty(turn.turnId)) return turn.turnId
}

// Preview only. Consumers still verify agent.wait and the final agent.read.
function createLiveText(receipt, prompt, emit, projectTurn = false, projectTool) {
  const chat = receipt?.chat
  if (!chat || ![chat.sessionId, chat.operationId, chat.fingerprint, chat.epoch, prompt].every(nonempty)) {
    return () => {}
  }
  const rows = new Map()
  const joinedTurns = new Set()
  let submission, latest, answerId
  let preview = ''
  let ended = false
  return function accept(event) {
    if (event?.type === 'end') ended = true
    if (ended || event?.sessionId !== chat.sessionId) return
    const snapshot = event.type === 'snapshot' || event.type === 'reset'
    const data = snapshot ? event.page : event.type === 'batch' ? event.batch : null
    if (!Array.isArray(data?.items) || !Array.isArray(data.submissions ?? []) ||
      !Array.isArray(data.removedItemIds ?? []) || (snapshot && data.sessionId !== chat.sessionId)) return
    if ((snapshot ? data.epoch : data.cursor?.epoch) !== chat.epoch) {
      ended = true
      return
    }
    if (snapshot) {
      rows.clear()
      joinedTurns.clear()
      submission = undefined
      latest = data.latestTurn
    } else if (Object.hasOwn(event, 'latestTurn')) latest = event.latestTurn

    // A queued draft can get a new clientMessageId at handoff. The following
    // text-only batches usually contain no submissions or user rows at all.
    for (const entry of data.submissions ?? []) {
      if (entry?.queuedMessageId === chat.operationId || entry?.clientMessageId === chat.operationId) {
        submission = entry
      } else if (entry?.answeredInTurn?.turnItemId) {
        joinedTurns.add(entry.answeredInTurn.turnItemId)
      }
    }
    for (const id of data.removedItemIds ?? []) rows.delete(id)
    for (const row of data.items) {
      if (!nonempty(row?.itemId) || !row.body) continue
      const previous = rows.get(row.itemId)
      if (previous?.revision > row.revision) continue
      if (!isPrimary(row)) {
        rows.delete(row.itemId)
        continue
      }
      const text = row.body.kind === 'message' ? messageText(row, previous, chat.imagePaths) : null
      rows.set(row.itemId, { ...row, text })
    }
    // The journal can establish a turn's userItemId before the dispatch
    // acknowledgement arrives. In either case require the same prompt and turn.
    if (!nonempty(submission?.clientMessageId) || !submission.clientMessageId.isWellFormed() ||
      submission.payloadFingerprint !== chat.fingerprint ||
      !['pending', 'accepted'].includes(submission.dispatchState)) return
    const answer = liveAnswer(rows, submission, latest, prompt, joinedTurns, projectTurn, projectTool)
    if (!answer?.text || (answerId && answerId !== answer.itemId)) return
    const next = answer.text
    if (next.length <= preview.length || !next.startsWith(preview) || !next.isWellFormed()) return
    answerId = answer.itemId
    emit(next.slice(preview.length))
    preview = next
  }
}

module.exports = { createLiveText, cancellableTurnId, completedQuestionText, ownedTurn }
