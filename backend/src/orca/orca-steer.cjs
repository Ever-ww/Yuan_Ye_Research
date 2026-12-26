'use strict'

// Only the owner of the current verified receipt may append to its turn.
// Orca's "accepted" is admission, not proof that the provider steered this turn.
const { createHash } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { checkedReply } = require('./bot.cjs')
const { readTurn } = require('./orca-journal.cjs')
const { cancellableTurnId, completedQuestionText } = require('./orca-live-text.cjs')
const { history } = require('./orca-switch.cjs')

const user = row => row.kind === 'message' && row.role === 'user'
const digest = texts => createHash('sha256').update(JSON.stringify(texts)).digest('hex')
const requireProof = ok => { if (!ok) throw Error('steer') }

// Remove only the exact extra user rows we can account for, then apply the
// existing single-owner verifier to the opener. Unknown inputs remain visible.
function verifiedPage(page, base, additions, turnItemId) {
  const { sessionId, epoch, fence } = base.chat
  if (page.sessionId !== sessionId || page.epoch !== epoch || page.fence !== fence ||
      !page.latestTurn?.itemId || (turnItemId && page.latestTurn.itemId !== turnItemId) ||
      page.queuedMessages?.some(m => m.state === 'waiting')) return
  if (!additions.length) return page
  const users = page.items.filter(r => user(r.body)).sort((a, b) =>
    a.sequence - b.sequence || (a.sequenceIndex ?? 0) - (b.sequenceIndex ?? 0))
  const extras = users.slice(-additions.length)
  const taken = new Set()
  for (const [index, { receipt, text }] of additions.entries()) {
    const { operationId, fingerprint } = receipt.chat
    const matches = page.submissions.filter(s =>
      s.clientMessageId === operationId || s.queuedMessageId === operationId)
    const [own] = matches
    const row = extras[index]
    if (matches.length !== 1 || taken.has(own) || !own.clientMessageId || !fingerprint ||
        own.payloadFingerprint !== fingerprint || own.dispatchState !== 'accepted' ||
        own.answeredInTurn?.via !== 'steer' || own.answeredInTurn.turnItemId !== turnItemId ||
        row?.itemId !== 'orca:' + encodeURIComponent(own.clientMessageId) ||
        row.shortened || row.textAppend || row.agentId || row.parentAgentId || row.producerKind === 'background' ||
        (row.turnScope?.kind === 'turn' && row.turnScope.turnItemId !== turnItemId) ||
        row.body.blocks?.length !== 1 || row.body.blocks[0].type !== 'text' || row.body.blocks[0].text !== text) return
    taken.add(own)
  }
  return { ...page, items: page.items.filter(row => !extras.includes(row)),
    submissions: page.submissions.filter(s => !taken.has(s)) }
}

// Verify both sides of the group. The next normal turn uses the last actual
// user + assistant pair as its checkpoint, just as agent.read presents it.
function groupReply(page, id, previous, count, hash, interrupted = false) {
  requireProof(page.state !== 'working' && Array.isArray(page.entries))
  const prompts = page.entries.filter(user).slice(-count)
  requireProof(prompts.length === count && prompts.every(p => !p.shortened && typeof p.text === 'string') &&
    digest(prompts.map(p => p.text)) === hash)
  const entries = page.entries.filter(item => item === prompts[0] || !prompts.includes(item))
  checkedReply({ ...page, entries }, id, prompts[0].text, previous, true, interrupted)
  const last = prompts.at(-1)
  return checkedReply({ ...page, limited: false, entries: page.entries.slice(page.entries.indexOf(last)) },
    id, last.text, null, true, interrupted)
}

// A confirmed steer may be followed by Stop, a disconnect, or a restart.
// Reconcile the exact group without applying or resending a previous edit.
async function recoverSteer({ call }, chat, checkpoint, snapshot) {
  const match = /^steer:(\d+):(.+)$/.exec(chat.requestId)
  if (!match) throw Error('pending')
  const requestId = match[2]
  const done = snapshot?.done ?? await call('agent.wait', { requestId, timeoutMs: 1500 }, { timeoutMs: 3500 })
  if (done.status !== 'done' || done.turn !== 'shared' || done.requestId !== requestId ||
      done.orcaSessionId !== chat.id || !['success', 'failure', 'cancellation'].includes(done.outcome)) {
    throw Error('pending')
  }
  const page = snapshot?.page ?? await readTurn(call, chat.id)
  const reply = groupReply(page, chat.id, chat.lastTurn ? chat : null, Number(match[1]),
    chat.promptHash, done.outcome !== 'success')
  const verified = { id: chat.id, lastTurn: reply.lastTurn }
  checkpoint(verified)
  return verified
}

class TurnControl {
  constructor(transport, signal, emit, checkpoint, steerable = true) {
    this.transport = transport
    this.signal = signal
    this.emit = emit
    this.checkpoint = checkpoint
    this.steerable = steerable
    this.additions = []
    // A host can opt into verified interactive prompts even
    // when this harness does not support steering or live text.
    let last = ''
    this.blocked = (reason, page) => {
      if (this.prompts && ['', 'permission', 'question'].includes(reason)) {
        return this.prompts.observe(reason, page)
      }
      if (['', 'permission', 'question'].includes(reason) && last !== reason && !signal.aborted) {
        last = reason
        emit({ blockedOn: reason })
      }
    }
  }

  open(receipt, prompt, previous, steering) {
    this.base = receipt
    this.prompt = prompt
    this.previous = previous
    this.prompts?.open(receipt, prompt, () => this.snapshot(), {
      // snapshot() has already proved each locally accepted addition.
      verifiedSteer: () => this.additions.length ? this.turnItemId : undefined,
    })
    this.ready = this.steerable && steering === 'inject' && !!receipt.chat?.sessionId && !!receipt.chat.operationId
    this.emit({ ready: this.ready })
  }

  command(command) {
    const { id, instruction } = command
    if (Object.hasOwn(command, 'promptId')) {
      if (!this.prompts || this.inflight || this.promptInflight || this.uncertain) {
        this.emit({ id, status:'inactive' })
        return
      }
      this.promptInflight = this.prompts.answer(command).then(status => {
        this.promptInflight = null
        this.emit({ id, status })
        this.prompts.acknowledged(command, status)
      })
      return
    }
    if (!this.ready || this.inflight || this.promptInflight || this.signal.aborted || !instruction?.trim()) {
      this.emit({ id, status: 'inactive' })
      return
    }
    this.inflight = this.append(instruction).catch(() => {
      // After a mutation starts, no failure can be interpreted as a safe retry.
      if (!this.sending) return 'inactive'
      this.uncertain = true
      this.ready = false
      return 'unknown'
    }).then(status => {
      this.inflight = null
      this.emit({ id, status })
    })
  }

  async close() {
    this.ready = false
    if (this.prompts) this.prompts.closed = true
    await Promise.all([this.inflight,this.promptInflight])
  }

  async snapshot(additions = this.additions) {
    const page = await history(this.transport, this.base.chat.sessionId)
    return verifiedPage(page, this.base, additions, this.turnItemId)
  }

  async append(instruction) {
    // The opening receipt may arrive before its journal entry. Only reads
    // may be retried. Recheck ownership immediately before the single send.
    let page
    for (let i = 0; i < 12 && this.ready && !this.signal.aborted; i++) {
      page = await this.snapshot()
      if (cancellableTurnId(this.base, this.prompt, page)) break
      await delay(120)
    }
    if (!this.ready || this.signal.aborted || !cancellableTurnId(this.base, this.prompt, page)) return 'inactive'
    this.turnItemId = page.latestTurn.itemId
    const text = '补充要求：' + instruction
    const id = this.base.orcaSessionId
    this.sending = true
    const sent = await this.transport.call('agent.send', { id, text, now: true })
    if (sent.status === 'refused') {
      this.sending = false
      return 'refused'
    }
    const { receipt } = sent
    requireProof(sent.status === 'accepted' && receipt?.orcaSessionId === id && receipt.requestId &&
      receipt.requestId !== this.base.requestId && receipt.chat?.operationId && receipt.chat.fingerprint &&
      ['sessionId', 'epoch', 'fence'].every(k => receipt.chat[k] === this.base.chat[k]) &&
      !this.additions.some(a => a.receipt.requestId === receipt.requestId))
    const next = [...this.additions, { receipt, text }]
    for (let i = 0; i < 32; i++) {
      const joined = await this.snapshot(next)
      if (joined && (cancellableTurnId(this.base, this.prompt, joined) ||
          completedQuestionText(this.base, this.prompt, joined, true))) {
        this.additions = next
        this.hash = digest([this.prompt, ...next.map(a => a.text)])
        this.checkpoint({ ...this.previous, id, requestId: 'steer:' + (next.length + 1) + ':' +
          this.base.requestId, promptHash: this.hash })
        this.sending = false
        return 'accepted'
      }
      await delay(150)
    }
    throw Error('steer')
  }

  stop() {
    if (this.inflight || this.additions.length || this.uncertain) return this.cancelGroup()
  }

  async cancelGroup() {
    await this.close()
    if (this.uncertain) return
    const page = await this.snapshot()
    const turnId = cancellableTurnId(this.base, this.prompt, page)
    if (!turnId) return
    const envelope = this.transport.optionEnvelope(page.sessionId, page.fence, { turnId }, 'agentSession.cancel')
    await this.transport.call('agentSession.cancel', { envelope, turnId })
  }

  async verifiedReply(done) {
    requireProof(!this.uncertain)
    if (!this.additions.length) return
    const { call } = this.transport
    const id = this.base.orcaSessionId
    const check = (value, requestId) => requireProof(value.status === 'done' && value.outcome === 'success' &&
      value.turn === 'shared' && value.orcaSessionId === id && value.requestId === requestId)
    check(done, this.base.requestId)
    await Promise.all(this.additions.map(async ({ receipt: { requestId } }) => {
      check(await call('agent.wait', { requestId, timeoutMs: 1500 }, { timeoutMs: 3500 }), requestId)
    }))
    const page = await readTurn(call, id, true, this.base.chat.sessionId)
    const reply = groupReply(page, id, this.previous, this.additions.length + 1, this.hash)
    const journal = await this.snapshot()
    requireProof(journal && completedQuestionText(this.base, this.prompt, journal, true) === reply.text)
    return reply
  }
}

module.exports = { TurnControl, recoverSteer }
