export const historyFaults = [null, 'short-answer', 'short-journal-answer', 'foreign-session', 'foreign-journal']

// Add the same native Orca projection to the Write, Note and Skills fixtures.
// Only the first turn used a tool. A later, clean turn still sees limited=true.
export function shortenFirstTool(handlers, fault) {
  const read = handlers['agent.read']
  const history = handlers['agentSession.history']
  let page
  handlers['agent.read'] = params => {
    const result = read(params)
    if (params.limit === 1 || result.entries.at(-1)?.role !== 'assistant') return result
    const entries = result.entries.slice()
    entries.splice(1, 0, { kind: 'tool', name: 'search', state: 'completed', shortened: true })
    let latestTurn
    const items = entries.map(({ kind, role, text }, index) => {
      const itemId = 'row-' + index
      if (role === 'user') latestTurn = { itemId: 'turn-' + index,
        turn: { userItemId: itemId, state: 'completed', outcome: 'success' } }
      const turnScope = { kind: 'turn', turnItemId: latestTurn.itemId }
      return kind === 'tool'
        ? { itemId, turnScope, shortened: true, body: { kind: 'tool-call', state: 'completed' } }
        : { itemId, turnScope, body: { kind, role, blocks: [{ type: 'text', text }] } }
    })
    page = { sessionId: params.id, items, latestTurn, epoch: 'sample', fence: 1, submissions: [], hasOlder: false }
    if (fault === 'short-answer') entries[entries.length - 1] = { ...entries.at(-1), shortened: true }
    if (fault === 'short-journal-answer') items.at(-1).shortened = true
    if (fault === 'foreign-journal') page.sessionId = 'another-session'
    const orcaSessionId = fault === 'foreign-session' ? 'another-session' : params.id
    return { ...result, orcaSessionId, entries, kind: 'chat', source: 'chat', limited: true }
  }
  handlers['agentSession.history'] = params =>
    page && params.direction === 'tail' && params.limit > 1 ? { ok: true, page } : history(params)
}
