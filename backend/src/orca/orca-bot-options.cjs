'use strict'

const { isAbsolute, join } = require('node:path')

const list = value => Array.isArray(value) ? value : []
const valid = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max &&
  s.trim() === s && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s)

// Only load catalog modules shipped beside the verified local launcher.
// A different Orca build can lack either module. Never guess permission modes.
function installed(cli, file, method, agent) {
  if (typeof cli !== 'string' || !isAbsolute(cli)) return
  try {
    return require(join(cli, '..', 'shared', file))[method](agent)
  } catch { return undefined }
}

function choices(rows, key, max, enrich) {
  const unique = new Map()
  for (const row of list(rows)) {
    const id = row?.[key]
    if (!valid(id, max) || unique.has(id)) continue
    unique.set(id, { id, label: valid(row.label, 512) ? row.label : id, ...enrich?.(row) })
  }
  return [...unique.values()]
}

function seededEfforts(model) {
  const effort = list(model?.options).find(option => option?.id === 'effort')?.kind
  return effort?.type === 'select' ? list(effort.choices) : []
}

async function agentOptions(call, cli, id) {
  const modes = installed(cli, 'agent-launch/permissions/agent-chat-permission-support.js',
    'agentChatPermissionModes', id)?.modes
  const permissions = [...new Set(list(modes).filter(mode =>
    ['ask', 'accept-edits', 'auto', 'full-access'].includes(mode)))]
  const seed = installed(cli, 'agent-session/options/agent-session-option-catalog.js',
    'getAgentSessionOptionLaunchCatalog', id)
  const fallback = list(seed?.models)
  let catalog
  try {
    // A sessionless read without savedOnly may start a provider listing.
    // On older hosts use only the bundled seeds instead of retrying without it.
    catalog = await call('agentSession.modelCatalog', { agent: id, savedOnly: true })
  } catch { /* A missing listing does not prevent default or custom model entry. */ }
  const listed = catalog?.origin !== 'unknown' && Array.isArray(catalog?.models)
  const rows = listed ? catalog.models : fallback
  const models = choices(rows, 'id', 512, row => {
    let levels = listed ? [...list(row.efforts), ...list(row.chatEfforts)] : seededEfforts(row)
    if (listed && row.effortsKnown === false && !levels.length) {
      levels = seededEfforts(fallback.find(item => item?.id === row.id))
    }
    return { efforts: choices(levels, 'value', 128) }
  })
  return { id, models, permissions }
}

async function creationOptions(call, cli) {
  const host = await call('bots.agentChoices', {})
  // The New Bot list also includes install-first entries. Only offer agents
  // the host can run now, in its catalog order, without installing anything.
  if (!Array.isArray(host?.newChatAgents) || (host.agents !== undefined && !Array.isArray(host.agents))) {
    throw new Error('Missing Orca agent choices')
  }
  const ready = new Set(host.newChatAgents.filter(item => item && !item.unavailable).map(item => item.agent))
  const ids = [...new Set(host.agents ?? ready)].filter(id =>
    typeof id === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(id) && ready.has(id) && !host.unavailable?.[id])
  const agents = await Promise.all(ids.map(id => agentOptions(call, cli, id)))
  // No synthetic 'default' model, effort or permission. Absence inherits
  // Orca's current settings and leaves a model actually named 'default' valid.
  return { defaultAgent: ids.includes(host.defaultAgent) ? host.defaultAgent : ids[0] ?? '', agents }
}

module.exports = { creationOptions }
