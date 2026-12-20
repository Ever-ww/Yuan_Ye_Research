'use strict'

const { setTimeout: delay } = require('node:timers/promises')
const { projectHistory } = require('./orca-journal.cjs')

const unavailable = new Set(['unread', 'host_stopped', 'receipt_unavailable', 'receipt_unreadable', 'admission_unknown'])

// Only an existing receipt is eligible for another wait. A read is a useful
// liveness check but cannot prove that a reply belongs to this request.
async function waitForReceipt(transport, id, requestId, signal, recovering = false, blocked) {
  // The live bridge retains Stop and Steer even through long compilation and
  // approval waits. A detached recovery only needs one short observation.
  const end = recovering ? Date.now() + 8500 : Infinity
  let failures = 0
  for (let attempt = 0; !recovering || attempt < 2; attempt++) {
    const timeoutMs = Math.min(recovering ? 3500 : 3000, end - Date.now())
    if (timeoutMs <= 0 || signal?.aborted) break
    let done
    try {
      done = await transport.call('agent.wait', { requestId, timeoutMs }, { timeoutMs: timeoutMs + 1500 })
    } catch { /* Recheck this receipt only. Never reissue the mutation. */ }
    if ((done?.requestId && done.requestId !== requestId) ||
        (done?.orcaSessionId && done.orcaSessionId !== id)) throw Error('turn')
    if (done?.status === 'done') {
      if (done.requestId !== requestId || done.orcaSessionId !== id) throw Error('turn')
      await blocked?.('', null)
      if (done.outcome === 'timed_out') throw Error('agent_timeout')
      if (done.outcome === 'failure' || done.outcome === 'cancellation') throw Error('agent_failure')
      if (done.outcome !== 'success') throw Error('turn')
      return done
    }
    if (done?.status === 'refused' && done.requestId === requestId) throw Error('agent_failure')
    // Orca's timed_out is an observation window expiring (including queued
    // messages and permission prompts), not a terminal agent outcome.
    if (done?.status === 'timed_out') {
      failures = 0
      if (done.requestId === requestId) await blocked?.(done.blockedOn || '')
      continue
    }
    if (!done || (done.status === 'unproven' && unavailable.has(done.reason))) {
      if (++failures >= 3) throw Error('transport')
      if (failures > 1) await delay(200)
    } else throw Error('turn')
    if (signal?.aborted || Date.now() >= end) break
    let snapshot
    try {
      snapshot = await transport.call('agent.read', { id, limit: 1 }, { timeoutMs: 1500 })
    } catch { /* The next wait must still prove the send. */ }
    if (snapshot?.orcaSessionId && snapshot.orcaSessionId !== id) throw Error('context')
  }
  throw Error(failures ? 'transport' : 'pending')
}

async function read(transport, method, params) {
  for (let i = 0; i < 2; i++) {
    try {
      return await transport.call(method, params, { timeoutMs: 3500 })
    } catch (error) {
      if (['context', 'reply'].includes(error?.message)) throw error
      // One transient failure must not discard an accepted answer.
    }
  }
  throw Error('transport')
}

// Scope this adapter to one native project turn. YY's submit keeps ownership of
// live deltas, aborts and duplicate-prompt checks. Steer keeps its own journal
// proofs for each additional receipt, even across a lost wait response.
function observeProject(transport, signal, control) {
  const accepted = new Map()
  let switched = false, complete = false
  const wrapper = Object.create(transport)
  wrapper.projectTurn = true
  wrapper.call = async (method, params, options) => {
    if (method === 'agent.wait' && accepted.has(params.requestId)) {
      const { id, steer } = accepted.get(params.requestId)
      let done
      try {
        done = await waitForReceipt(transport, id, params.requestId, signal, steer, steer ? undefined : control?.blocked)
      } catch (error) {
        if (steer && error.message === 'turn') throw Error('steer')
        throw error
      }
      complete = true
      return done
    }
    if ((complete || switched) && (method === 'agentSession.history' || method === 'agent.read') &&
        !options && !signal?.aborted) {
      const result = await read(transport, method, params)
      if (method === 'agent.read' && result?.state === 'working') throw Error('pending')
      return projectHistory(transport.call, method, params, result)
    }
    if (method === 'agentSession.send' || (method === 'agent.send' && !params.now)) {
      signal?.throwIfAborted()
      control?.emit({dispatching:true})
    }
    let result
    try {
      result = await transport.call(method, params, options)
    } catch (error) {
      if (method === 'agent.send') throw Error('send')
      throw error
    }
    if (method === 'agent.send' && !params.now && result?.status === 'refused') throw Error('agent_failure')
    if (method === 'agent.send' && result?.status === 'accepted' && result.receipt?.orcaSessionId === params.id)
      accepted.set(result.receipt.requestId, { id: params.id, steer: !!params.now })
    if (method === 'agentSession.send' && result?.ok) switched = true
    return projectHistory(transport.call, method, params, result)
  }
  return wrapper
}

module.exports = { observeProject, read, waitForReceipt }
