// A read-only bridge for the Skills service. The caller supplies no paths,
// selectors or RPC methods. Ownership and visibility come from local Orca.
import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, parse, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import bot from './bot.cjs'
import { verifiedOrcaTarget } from './windows.mjs'

const key = value => process.platform === 'win32' ? value.toLowerCase() : value
const home = key(resolve(homedir()))
const bots = join(home, '.orca', 'bots')
const valid = value => typeof value === 'string' && value.length > 0 && !/[\x00-\x1f\x7f]/.test(value)

function local(row) {
  return row && row.hiddenAt == null && !row.hidden && !row.isHidden && row.visible !== false &&
    !row.isArchived && (row.hostId == null || row.hostId === 'local') &&
    !row.connectionId && !row.sshConnectionId && !row.runtimeOwnerEnvironmentId &&
    (!row.executionHostId || row.executionHostId === 'local') && !row.orcadRetained &&
    !row.botId && !row.botOwner && !row.botOwned
}

async function directory(path) {
  if (!valid(path) || !isAbsolute(path) || /^[\\/]{2}/.test(path) ||
      path.split(/[\\/]/).some(part => part === '.' || part === '..')) return false
  if (process.platform === 'win32' && !/^[a-z]:[\\/][^:]*$/i.test(path)) return false
  const target = key(resolve(path))
  if (target === key(parse(target).root) || target === home || target === bots ||
      target.startsWith(bots + sep)) return false
  try {
    const stat = await lstat(path)
    return stat.isDirectory() && !stat.isSymbolicLink() && key(await realpath(path)) === target
  } catch {
    return false
  }
}

function eligible(row, repo) {
  return local(row) && row.hostId === 'local' && row.repoId === repo.id &&
    valid(row.path) && row.id === repo.id + '::' + row.path &&
    row.isArchived === false && !row.isBare && !row.prunable && !row.removing &&
    !row.removalRecorded && !row.removalError && !row.git?.prunable && !row.git?.isBare &&
    (!row.git?.path || row.git.path === row.path) &&
    (repo.kind !== 'folder' || key(resolve(row.path)) === key(resolve(repo.path)))
}

// worktree.list is Orca's visibility-filtered catalog. A repository may have
// multiple checked-out branches, or no current workspace to authorize.
export async function skillProjects(call) {
  const { repos } = await call('repo.list', {}, { timeoutMs: 4000 })
  const { worktrees } = await call('worktree.list', { limit: 10000 }, { timeoutMs: 5000 })
  if (!Array.isArray(repos) || !Array.isArray(worktrees)) throw Error('catalog')
  const visible = new Map()
  for (const repo of repos) {
    if (!valid(repo?.id)) continue
    // A duplicated id cannot safely select a local vs. remote owner.
    visible.set(repo.id, visible.has(repo.id) ? null : repo)
  }
  const candidates = new Map()
  for (const row of worktrees) {
    const repo = visible.get(row?.repoId)
    if (!local(repo) || ![undefined, 'folder', 'git'].includes(repo.kind) ||
        !valid(repo.path) || !eligible(row, repo)) continue
    const path = key(resolve(row.path))
    candidates.set(path, candidates.has(path) ? null : { row, repo })
  }
  const queue = [...candidates.values()].filter(Boolean)
  const result = []
  // Do not fan out an unbounded number of RPCs in large workspaces.
  async function check() {
    while (queue.length) {
      const { repo, row } = queue.pop()
      if (!await directory(repo.path) || !await directory(row.path)) continue
      try {
        const { worktree, botOwned } = await call('worktree.show',
          { worktree: 'id:' + row.id }, { timeoutMs: 3000 })
        if (botOwned || !eligible(worktree, repo) || worktree.id !== row.id) continue
        const label = [worktree.displayName, repo.displayName, basename(row.path)]
          .find(value => valid(value) && value.trim())
        result.push({ path: resolve(row.path), name: label.trim().slice(0, 160) })
      } catch {
        // Never authorize a missing or unverifiable workspace.
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, check))
  return result.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
}

const botNames = { translate: '小译', explain: '小释', note: '小记', write: '小编', finder: '小技' }
const status = state => ({ state, skills: [], agentOnly: [], conflicts: [], unknown: [] })

// Orca reports one row per physical skill folder. A skill's description,
// folder, and the Bot's private metadata never cross this bridge.
function ownSkills(own) {
  if (!Array.isArray(own?.skills) || !Array.isArray(own.agentOnly)) return status('unavailable')
  const result = status('ready')
  const unique = new Map()
  for (const group of ['skills', 'agentOnly']) {
    for (const item of own[group]) {
      if (!valid(item?.name) || item.name.length > 160 || !item.name.trim() ||
          /[/\\:\u202a-\u202e\u2066-\u2069]/.test(item.name)) return status('unavailable')
      const name = item.name.trim()
      const id = name.normalize('NFKC').toLowerCase()
      if (unique.has(id)) {
        // Do not choose a winner when two folders claim the same name.
        unique.get(id).conflict = true
        continue
      }
      unique.set(id, { name, group, loadedBy: item.loadedBy, conflict: item.disabled === true || item.enabled === false })
    }
  }
  for (const { name, group, loadedBy, conflict } of unique.values()) {
    if (conflict || (Array.isArray(loadedBy) && !loadedBy.length)) {
      result.conflicts.push(name)
    } else if (!Array.isArray(loadedBy) || loadedBy.some(x => x !== 'agents' && x !== 'claude')) {
      // Old Orca builds report the folder but omit which agents load it.
      result.unknown.push(name)
    } else if (group === 'agentOnly' || !loadedBy.includes('agents') || !loadedBy.includes('claude')) {
      result.agentOnly.push({ name, loadedBy: [...new Set(loadedBy)] })
    } else {
      result.skills.push(name)
    }
  }
  return result
}

// Query only YY's five local Bot identities. The native scan takes an empty
// project list: workspace selections are reported separately by YY.
export async function botSkillStatus(call) {
  const { botsEnabled, bots } = await call('bots.list', undefined, { timeoutMs: 4000 })
  if (typeof botsEnabled !== 'boolean' || !Array.isArray(bots)) throw Error('catalog')
  const rows = await Promise.all(Object.entries(botNames).map(async ([consumer, name]) => {
    const matches = bots.filter(row => row?.name === name && row.hostId === 'local')
    if (matches.length > 1) return [consumer, status('conflict')]
    if (!matches.length) return [consumer, status('missing')]
    const [match] = matches
    if (!botsEnabled || match.paused || match.disabled || match.enabled === false) return [consumer, status('paused')]
    if (!valid(match.id) || !match.id.trim() || match.id.length > 512 ||
        bots.some(other => other !== match && other?.id === match.id)) return [consumer, status('unavailable')]
    try {
      const { own } = await call('bots.skillProjects.scan', { botId: match.id, repoIds: [] }, { timeoutMs: 5000 })
      return [consumer, ownSkills(own)]
    } catch {
      return [consumer, status('unavailable')]
    }
  }))
  return Object.fromEntries(rows)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const botView = process.argv.length === 3 && process.argv[2] === '--bot-skills'
    if (process.argv.length !== 2 && !botView) throw Error('arguments')
    const { launcher } = await verifiedOrcaTarget()
    const read = botView ? botSkillStatus : skillProjects
    process.stdout.write(JSON.stringify(await read(bot.runtime(launcher).call)) + '\n')
  } catch {
    // Never forward subprocess errors, handshake details or raw RPC responses.
    process.exitCode = 1
    process.stdout.write('[]\n')
  }
}
