'use strict'

// All native identifiers, fences and mappings live only in this task's pipe.
// A browser can answer a card it saw, never nominate a session or an RPC.
const { createHash, randomUUID } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { ownedTurn } = require('./orca-live-text.cjs')
const { confirmProjectChat } = require('./orca-workspace.cjs')

const maxBytes = 48 * 1024
const intents = new Set(['allow_once','allow_always','reject_once','reject_always'])
const sensitive = /(?:orca:(?:\/\/|%2f)|#pairing|[?&](?:code|key|sig|token)=|(?:api[-_ ]?key|authorization|password|passwd|access[-_ ]?token|secret|cookie|credential)\s*["']?\s*[:=]|bearer\s+|-----BEGIN [\w ]*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|AIza)[\w-]{6,}|<(?:think|reasoning)>)/i
const validText = value => typeof value === 'string' && value.isWellFormed() &&
  !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value)
const nativeId = value => validText(value) && !!value.trim() && value.length <= 1024
const within = value => Buffer.byteLength(JSON.stringify(value)) <= maxBytes
const check = ok => { if (!ok) throw Error('unsupported') }
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function text(value) {
  // A clipped or redacted command cannot be the basis of informed consent.
  // Leave these cards in Orca instead of offering incomplete choices.
  check(validText(value) && !sensitive.test(value))
  return value
}

function optional(source, names) {
  const fields = {}
  for (const key of names) if (source[key] != null) fields[key] = text(source[key])
  return fields
}

function options(list, approval = false) {
  check(Array.isArray(list) && list.length <= 64 && (!approval || list.length))
  check(new Set(list.map(o => o.id)).size === list.length)
  return list.map((o,i) => {
    check(nativeId(o.id) && text(o.label).trim())
    check(o.intent === undefined || (approval && intents.has(o.intent)))
    return {id:'o' + (i + 1), label:o.label, ...optional(o,['description','preview']),
      ...(o.intent && {intent:o.intent})}
  })
}

function projectApproval(body) {
  const {subject, matchedAskRule:rule} = body
  check(text(body.title).trim())
  const details = []
  if (body.detail != null) details.push(text(body.detail))
  if (subject) {
    // URL sign-in, unsupported subject types and auto-review overrides must
    // stay on the native surface. A plan is shown in full as plain text.
    check(subject.kind === 'plan' && text(subject.text).trim())
    if (subject.filePath) details.push(text(subject.filePath))
    details.push(subject.text)
  }
  if (rule) details.push([text(rule.source), text(rule.toolName),
    ...(rule.ruleContent ? [text(rule.ruleContent)] : [])].join(' · '))
  return {
    kind:'approval', title:body.title, options:options(body.options,true),
    ...optional(body,['toolName','description','decisionReason','blockedPath']),
    ...(details.length && {detail:details.join('\n\n')}),
    ...(body.personOnly === true && {personOnly:true}),
    ...(body.declineFeedback === true && {declineFeedback:true}),
  }
}

function projectQuestions(body) {
  // Matches Orca's agentSessionPromptQuestions, including its ungrouped q1.
  const rows = body.questions ?? [{ ...body, id:body.freeTextQuestionId ?? 'q1', multiSelect:false }]
  check(Array.isArray(rows) && rows.length > 0 && rows.length <= 4 &&
    new Set(rows.map(q => q.id)).size === rows.length)
  const questions = rows.map((q,i) => {
    check(nativeId(q.id) && text(q.question).trim() && typeof q.multiSelect === 'boolean')
    const freeText = nativeId(q.freeTextQuestionId)
    const choices = options(q.options)
    check(choices.length || freeText)
    return {id:'q' + (i+1), question:q.question, multiSelect:q.multiSelect, options:choices,
      ...optional(q,['header']), ...(q.skippable === true && {skippable:true}),
      ...(freeText && {freeText:true, ...optional(q.freeTextInput ?? {},['placeholder','initialValue']),
        ...(q.freeTextInput?.allowEmpty === true && {allowEmpty:true})})}
  })
  return {questions, rows}
}

function fieldsFor(card, command) {
  const {row, prompt, questions} = card
  const fields = {itemId:row.itemId, expectedRevision:row.revision}
  const exact = (obj, keys) => check(Object.keys(obj).every(key => keys.includes(key)))
  check(within(command))
  if (prompt.kind === 'approval') {
    exact(command,['id','promptId','optionId','feedback'])
    const index = prompt.options.findIndex(o => o.id === command.optionId)
    check(index >= 0)
    fields.optionId = row.body.options[index].id
    if (command.feedback !== undefined) {
      check(prompt.declineFeedback && prompt.options[index].intent === 'reject_once' &&
        validText(command.feedback) && command.feedback.trim() && command.feedback.length <= 16384)
      fields.feedback = command.feedback
    }
    return fields
  }
  exact(command,['id','promptId','answers'])
  check(Array.isArray(command.answers) && command.answers.length === questions.length)
  let answered = false
  fields.answers = prompt.questions.map((q,i) => {
    const a = command.answers.find(a => a?.questionId === q.id)
    check(a && Array.isArray(a.optionIds) && new Set(a.optionIds).size === a.optionIds.length)
    exact(a,['questionId','optionIds','other'])
    const optionIds = a.optionIds.map(id => {
      const index = q.options.findIndex(o => o.id === id)
      check(index >= 0)
      return questions[i].options[index].id
    })
    if (a.other !== undefined) check(q.freeText && validText(a.other) && (a.other.trim() || q.allowEmpty))
    const count = optionIds.length + Number(a.other !== undefined)
    check((count || q.skippable) && (q.multiSelect || count <= 1))
    if (count) answered = true
    return {questionId:questions[i].id, optionIds, ...(a.other !== undefined && {other:a.other})}
  })
  check(answered)
  return fields
}

function accepted(result, fields) {
  const value = result?.value
  const resolution = value?.resolution
  if (result?.ok === false && result.refusal?.code) return 'unsupported'
  if (result?.ok !== true || value?.itemId !== fields.itemId ||
      !Number.isSafeInteger(value.revision) || value.revision <= fields.expectedRevision ||
      resolution?.state !== 'resolved') return 'unknown'
  const matched = fields.answers ? isDeepStrictEqual(resolution.answers, fields.answers) :
    resolution.selectedOptionId === fields.optionId && resolution.feedback === fields.feedback
  return matched ? 'accepted' : 'unknown'
}

class PromptCards {
  constructor(transport, cwd, sessionId, signal, emit, verifySession) {
    Object.assign(this,{transport,sessionId,signal,emit})
    this.verifySession = verifySession ?? (() => confirmProjectChat(transport.call,cwd,sessionId,signal))
    this.known = new Map()
    this.reason = ''
  }

  open(receipt, prompt, snapshot, {previousTurn,verifiedSteer} = {}) {
    Object.assign(this,{receipt,prompt,snapshot,previousTurn,verifiedSteer})
  }

  // 'blockedOn' is a hint only. Verify the opener, operation fingerprint,
  // epoch, author, actionable set and exact turn scope independently.
  candidate(page) {
    const {receipt,sessionId} = this
    const chat = receipt?.chat
    check(receipt?.orcaSessionId === sessionId && chat?.sessionId === sessionId &&
      page?.sessionId === sessionId && !page.hasNewer && page.epoch === chat.epoch &&
      Number.isSafeInteger(page.fence) && page.fence > 0 && Array.isArray(page.actionablePromptIds) &&
      !page.queuedMessages?.some(m => m.state === 'waiting'))
    const match = ownedTurn(receipt,this.prompt,page)
    const latest = match?.latest
    check(latest?.itemId && latest.itemId !== this.previousTurn && latest.turn.userItemId && latest.turn.turnId &&
      (!latest.turn.steered || this.verifiedSteer?.() === latest.itemId) &&
      (latest.turn.state === 'running' || latest.turn.outcome === 'success'))
    if (chat.target) {
      // Switching providers can acquire a new fence. The first matched
      // snapshot binds it; every subsequent submit must match it again.
      const submission = page.submissions.find(s =>
        s.queuedMessageId === chat.operationId || s.clientMessageId === chat.operationId)
      const picked = submission?.targetSelection
      if (picked) check(picked.agent === chat.target.agent && Object.entries(chat.target.options)
        .every(([key,value]) => picked.options?.[key] === value))
    } else check(chat.fence === page.fence)
    const actionable = new Set(page.actionablePromptIds)
    const row = match.replies.find(r => actionable.has(r.itemId) && r.turnScope?.kind === 'turn' &&
      r.turnScope.turnItemId === latest.itemId && r.body.resolution?.state === 'pending' &&
      ['question','approval'].includes(r.body.kind))
    check(row && !row.shortened && !row.textAppend && !row.recovered && row.agentId == null &&
      row.parentAgentId == null && row.producerKind !== 'background' &&
      Number.isSafeInteger(row.revision) && row.revision > 0 &&
      page.items.filter(r => r.itemId === row.itemId).length === 1)
    const key = hash([row.itemId,row.revision])
    const owner = hash([page.fence,latest.itemId,latest.turn.turnId])
    if (this.owner) check(this.owner === owner)
    else this.owner = owner
    const signature = hash([owner,row.body])
    const prior = this.known.get(key)
    if (prior) {
      check(!prior.used && prior.signature === signature)
      return prior
    }
    const id = randomUUID()
    const group = row.body.kind === 'question' ? projectQuestions(row.body) : null
    const prompt = group ? {id,kind:'question',questions:group.questions} : {id,...projectApproval(row.body)}
    check(within(prompt))
    const card = {prompt,signature,row,questions:group?.rows,fence:page.fence}
    this.known.set(key,card)
    return card
  }

  publish(reason, card) {
    if (this.signal.aborted || this.closed || (reason === this.reason && this.active === card)) return
    if (this.active && this.active !== card) this.active.used = true
    this.reason = reason
    this.active = card
    this.emit({blockedOn:reason, ...(card && {prompt:card.prompt})})
  }

  async observe(reason, page) {
    if (!reason && (!this.active || page === null)) return this.publish('')
    if (this.busy || this.signal.aborted || this.closed) return
    if (!page) {
      try { page = await this.snapshot() }
      catch {
        // Do not retire an alias on a lost history read. A human click will
        // still need a fresh, successful ownership check before dispatch.
        if (!this.active) this.publish(reason)
        return
      }
    }
    try {
      const card = this.candidate(page)
      if (card !== this.active) {
        await this.verifySession()
      }
      if (!card.used && !this.busy) this.publish(card.prompt.kind === 'approval' ? 'permission' : 'question',card)
    } catch {
      // Unsupported or incomplete cards remain answerable in native Orca.
      if (!this.busy) this.publish(reason)
    }
  }

  async answer(command) {
    const card = this.active
    if (this.closed || this.busy || this.signal.aborted || !card || card.used ||
        command.promptId !== card.prompt.id || !Number.isSafeInteger(command.id) || command.id <= 0) return 'inactive'
    let fields
    try { fields = fieldsFor(card,command) } catch { return 'refused' }
    this.busy = true
    let dispatched = false
    try {
      // A click may arrive after the user acted in Orca, the project moved
      // or a new turn started. Never answer from the displayed copy alone.
      const {call,optionEnvelope} = this.transport
      await this.verifySession()
      if (this.candidate(await this.snapshot()) !== card || this.active !== card ||
          this.signal.aborted || this.closed) return 'inactive'
      const kind = card.prompt.kind
      const envelope = optionEnvelope(this.sessionId, card.fence, fields, 'agentSession.respondTo:' + kind)
      const method = kind === 'approval' ? 'agentSession.respondToApproval' : 'agentSession.respondToQuestion'
      dispatched = true
      return accepted(await call(method,{envelope,...fields}),fields)
    } catch {
      return dispatched ? 'unknown' : 'inactive'
    } finally {
      // A lost acknowledgement is not permission to submit another choice.
      card.used = true
      this.busy = false
    }
  }

  acknowledged(command, status) {
    if (this.active?.prompt.id !== command.promptId || !this.active?.used) return
    this.publish(status === 'accepted' || status === 'inactive' ? '' : this.reason)
  }
}

module.exports = { PromptCards }
