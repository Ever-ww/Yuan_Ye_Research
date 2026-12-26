'use strict'

const { imageMessage } = require('./orca-images.cjs')

// agent.read only exposes 100 entries, including every tool call. A native
// tool run can outlive that window. Page its immutable history back
// to the *same* turn opener for the existing receipt and interrupt checks.
const user = row => row.kind === 'message' && row.role === 'user'
const assistant = row => row.kind === 'message' && row.role === 'assistant'
const primary = row => row.agentId == null && row.parentAgentId == null && row.producerKind !== 'background'

async function readHistory(call, sessionId, limit, includePrior = false) {
  const result = await call('agentSession.history', { sessionId, direction: 'tail', limit })
  const { page } = result
  const turn = page?.latestTurn
  const opener = turn?.turn?.userItemId
  // A saved previous exchange also needs its user row to validate lastTurn.
  // That opener can be just outside this page on a long compilation.
  const enough = rows => {
    const index = rows.findIndex(row => row.itemId === opener)
    return index >= 0 && (!includePrior || rows.slice(0,index).some(row => primary(row) && user(row.body)))
  }
  if (!result.ok || !opener || !page.hasOlder || enough(page.items)) return result
  if (page.sessionId !== sessionId || page.hasNewer || !page.epoch || !page.fence) throw Error('context')
  let cursor = page.window?.oldest
  const items = page.items.slice()
  const submissions = new Map(page.submissions.map(s => [s.clientMessageId, s]))
  if (submissions.size !== page.submissions.length) throw Error('context')
  // Bound work even if a damaged journal reports a nonadvancing cursor.
  for (let depth = 0; depth < 8 && cursor?.epoch === page.epoch; depth++) {
    const older = await call('agentSession.history', { sessionId, direction:'before', cursor, limit:200 })
    const prev = older.page
    if (!older.ok || prev.sessionId !== sessionId || prev.epoch !== page.epoch || prev.fence !== page.fence ||
        (prev.latestTurn && prev.latestTurn.itemId !== turn.itemId) ||
        !(prev.window?.oldest?.sequence < cursor.sequence)) throw Error('context')
    for (const submission of prev.submissions) {
      const seen = submissions.get(submission.clientMessageId)
      if (seen && seen.payloadFingerprint !== submission.payloadFingerprint) throw Error('context')
      if (!seen) submissions.set(submission.clientMessageId, submission)
    }
    items.unshift(...prev.items)
    if (enough(items) || (!prev.hasOlder && items.some(row => row.itemId === opener))) {
      return { ...result, page: { ...page, items, submissions:[...submissions.values()], hasOlder:prev.hasOlder,
        window: { ...page.window, oldest: prev.window.oldest } } }
    }
    if (!prev.hasOlder) break
    cursor = prev.window.oldest
  }
  throw Error('context')
}

function message(row) {
  if (!row || !primary(row) || row.shortened || row.textAppend || row.body.kind !== 'message') throw Error('reply')
  const text = imageMessage(row)?.text ?? (row.body.blocks?.every(block => block.type === 'text' &&
    typeof block.text === 'string') ? row.body.blocks.map(block => block.text).filter(Boolean).join('\n').trim() : null)
  if (text === null) throw Error('reply')
  if (!text.isWellFormed()) throw Error('reply')
  return { kind:'message', role:row.body.role, text, createdAt:row.createdAt }
}

async function extendRead(call, id, result, sessionId) {
  // Orca's limited also means *any* shortened tool row, even when the
  // complete first exchange is present. A trailing tool can omit state.
  // Resolve both against the actual journal, never just clear limited.
  const end = result.entries?.at(-1)
  const startIndex = result.entries?.findLastIndex(user)
  const trailing = entry => ['tool','approval','question'].includes(entry?.kind)
  if (!end || result.state === 'working') return result
  // A limited summary can omit the optional projection labels. Require the
  // exact session ID and structured history in that case, too.
  if (!result.limited && (result.kind !== 'chat' || result.source !== 'chat' ||
      (!trailing(end) && !user(end) && !trailing(result.entries[startIndex - 1])))) return result
  if ((result.kind && result.kind !== 'chat') || (result.source && result.source !== 'chat')) throw Error('reply')
  if (result.orcaSessionId !== id || end.pending || (!trailing(end) && !user(end) && !assistant(end))) throw Error('reply')
  const { ok, page } = await readHistory(call, sessionId, 200, true)
  const { turn, itemId } = page?.latestTurn ?? {}
  if (!ok || page?.sessionId !== sessionId || page.hasNewer || page.working || !itemId ||
      page.actionablePromptIds?.length || page.queuedMessages?.some(q => q.state === 'waiting')) throw Error('reply')
  // Leave stopped/failed turns intact for explicit interruption recovery.
  if (['failure','cancellation'].includes(turn?.outcome)) return result
  if (turn?.state !== 'completed' || turn.outcome !== 'success' || !turn.userItemId) throw Error('reply')
  const primaryRows = page.items.filter(primary)
  const start = primaryRows.findIndex(row => row.itemId === turn.userItemId)
  const rows = primaryRows.slice(start)
  if (start < 0 || !user(rows[0].body) || primaryRows.findLastIndex(r => r.itemId === turn.userItemId) !== start ||
      rows.some(row => row.body.contextClear ||
      row.body.presentation === 'history-item-too-large' ||
      (row.turnScope?.kind === 'turn' && row.turnScope.turnItemId !== itemId) ||
      (row.body.kind === 'tool-call' && !['completed','failed'].includes(row.body.state)) ||
      row.body.resolution?.state === 'pending')) throw Error('reply')
  const prompts = rows.filter(row => user(row.body)).map(message)
  if (turn.steered && prompts.length === 1) throw Error('reply')
  const raw = result.entries.filter(user)
  const current = raw.slice(-prompts.length)
  if ((!current.length && !result.limited) || current.some((row, index) =>
      row.shortened || row.pending || row.text !== prompts.at(index - current.length).text)) throw Error('reply')
  const last = rows.findLast(row => assistant(row.body))
  const answer = result.entries.slice(startIndex + 1).findLast(assistant)
  const final = []
  if (last) {
    if (last.turnScope?.kind !== 'turn' || last.turnScope.turnItemId !== itemId ||
        !answer || answer.shortened || answer.pending || message(last).text !== answer.text ||
        rows.slice(rows.indexOf(last) + 1).some(row => user(row.body))) throw Error('reply')
    final.push(answer)
  } else if (answer) throw Error('reply')
  const prior = primaryRows.slice(0, start)
  const priorIndex = prior.findLastIndex(row => user(row.body))
  const context = []
  if (priorIndex >= 0) {
    const exchange = prior.slice(priorIndex)
    if (exchange.some(row => row.body.contextClear)) throw Error('context')
    context.push(message(exchange[0]))
    const previous = exchange.findLast(row => assistant(row.body))
    if (previous) context.push(message(previous))
  }
  const priorPrompt = raw.at(-prompts.length - 1)
  if (priorPrompt && (priorPrompt.shortened || priorPrompt.text !== context[0]?.text)) throw Error('context')
  return { ...result, entries:[...context, ...prompts, ...final], limited:page.hasOlder,
    emptyReply:!final.length && !turn.steered && prompts.length === 1 }
}

// All final and checkpoint reads enter here, even for Bots without a project
// observer. Never project away tools on the text-only translation/review path.
async function readTurn(call, id, allowTools = true, sessionId = id) {
  const result = await call('agent.read', { id, limit: allowTools ? 100 : 12 })
  if (!allowTools) return result
  // Only a matching completed journal may mark an empty answer.
  return extendRead(call, id, { ...result, emptyReply: false }, sessionId)
}

module.exports = { readTurn, readHistory }
