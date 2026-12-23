import { lstat, readFile, readdir } from 'node:fs/promises'
import { isAbsolute, join, win32 } from 'node:path'
import { pathToFileURL } from 'node:url'
import { catalog, newestFirst } from './agent-registry.mjs'

const executables = ['.exe', '.cmd', '.bat', '.com']
const missing = error => error.code === 'ENOENT' || error.code === 'ENOTDIR'
const denied = error => error.code === 'EACCES' || error.code === 'EPERM'

// Inspect only drive-qualified files. Do not send UNC, device or drive-relative
// names to the filesystem, follow junctions, or expand the user's shell syntax.
function localDrive(path) {
  return /^[a-z]:[\\/]/i.test(path) && !/[:*?"<>|\x00-\x1f]/.test(path.slice(2)) &&
    !/[\\/](?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[.\\/]|$)/i.test(path)
}

function localMetadata(stat) {
  const cache = new Map()
  async function inspect(path) {
    const parent = win32.dirname(path)
    if (parent !== path) await get(parent)
    const entry = await stat(path)
    if (entry.isSymbolicLink()) throw new Error('Indirect path')
    return entry
  }
  function get(path) {
    if (!cache.has(path)) cache.set(path, inspect(path))
    return cache.get(path)
  }
  return get
}

async function existingFile(file) {
  try {
    const stat = await lstat(file)
    if (!stat.isFile()) throw new Error('Unexpected file type')
    return stat
  } catch (error) {
    if (!missing(error)) throw error
    return null
  }
}

// Query only registered launch overrides. Never load the settings document into
// JS, execute a program, return an OS/SQLite error, or modify Orca's profile.
async function readCommands(root) {
  const file = join(root, 'profiles', 'local-default', 'profile-state.db')
  let before
  try {
    before = await localMetadata(lstat)(file)
    if (!before.isFile()) throw new Error('Unexpected profile type')
  } catch (error) {
    if (missing(error)) return null
    throw error
  }
  const { DatabaseSync } = await import('node:sqlite')
  const wal = await existingFile(file + '-wal')
  if (await existingFile(file + '-journal') || (wal && !(await existingFile(file + '-shm')))) {
    throw new Error('Profile in transition')
  }
  // A normal read-only open of a closed WAL database can still create sidecars.
  // Keep active WAL snapshots visible, and reject a concurrent reopen on a cold read.
  const uri = pathToFileURL(file).href + (wal ? '?mode=ro' : '?mode=ro&immutable=1')
  const db = new DatabaseSync(uri, { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF')
    const fields = catalog.map(({ id }) => {
      if (!/^[a-z][a-z0-9_-]*$/.test(id)) throw new Error('Invalid agent id')
      const path = `'$.agentCmdOverrides."${id}"'`
      return `CASE coalesce(json_type(payload, ${path}), 'null')
        WHEN 'null' THEN NULL WHEN 'text' THEN json_extract(payload, ${path}) ELSE 0 END AS "${id}"`
    })
    const row = db.prepare(`SELECT ${fields.join(', ')},
      CASE WHEN json_type(payload, '$.disabledTuiAgents')='array'
        THEN json_extract(payload, '$.disabledTuiAgents') ELSE '[]' END AS _disabled
      FROM profile_state_documents
      WHERE domain='settings' AND json_type(payload)='object'
      AND json_type(payload, '$.agentCmdOverrides')='object'`).get()
    if (!row) throw new Error('Unknown settings schema')
    if (!wal) {
      const after = await existingFile(file)
      if (!after || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs ||
          before.size !== after.size || await existingFile(file + '-wal') || await existingFile(file + '-journal')) {
        throw new Error('Profile changed')
      }
    }
    const { _disabled, ...overrides } = row
    return { overrides, disabled: new Set(JSON.parse(_disabled)) }
  } finally {
    db.close()
  }
}

// Orca-managed releases have a completion receipt. Ignore partial downloads,
// receipts for other platforms, and any member outside the version directory.
async function* managedCopies(root, { id, managed: executable }, stat) {
  if (!root || !executable) return
  const directory = join(root, 'agent-runtimes', id)
  try {
    if (!(await stat(directory)).isDirectory()) return
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort(newestFirst)) {
      if (!entry.isDirectory() || !/^\d[\w.-]*$/.test(entry.name)) continue
      const folder = join(directory, entry.name)
      const file = join(folder, '.install-complete.json')
      try {
        const info = await stat(file)
        if (!info.isFile() || info.size > 8192) continue
        const receipt = JSON.parse(await readFile(file, 'utf8'))
        if (receipt.platform !== 'win32' || receipt.arch !== process.arch || receipt.version !== entry.name ||
            !/^[\da-f]{64}([\da-f]{64})?$/.test(receipt.releaseId) || !Array.isArray(receipt.members) ||
            !receipt.members.some(item => item.path === executable)) continue
        let complete = true
        for (const member of receipt.members) {
          if (!/^[\w.-]+(\/[\w.-]+)*$/.test(member.path) || member.path.split('/').some(s => s === '.' || s === '..')) {
            complete = false
            break
          }
          const part = await stat(join(folder, member.path))
          if (!part.isFile() || !part.size || part.size !== member.bytes) {
            complete = false
            break
          }
        }
        if (complete) yield join(folder, executable)
      } catch (error) {
        if (denied(error)) throw error
      }
    }
  } catch (error) {
    if (!missing(error)) throw error
  }
}

function parseProgram(command, home) {
  command = command.replace(/^&\s+/, '')
  const first = /^(?:"([^"]+)"|'([^']+)'|([^\s'"]+))(?=\s|$)/.exec(command)
  if (!first || /[\0\r\n$\x60|<>]/.test(command) || /[&;(){}[\]*?!]/.test(command.slice(first[0].length))) return
  const program = first[1] || first[2] || first[3]
  if (/[?*[\]]|^%[^%]+%|^\w+=/.test(program) || (first[3] && /[&;(){}!]/.test(program))) return
  return /^~[\\/]/.test(program) && home ? win32.join(home, program.slice(2)) : program
}

// Read-only diagnostics and actual launches must resolve the same files. Only
// the detached launch helper supplies an accept function that runs a probe.
export async function findAgent(agent, options, probe = {}) {
  const unknown = { status: 'unknown', source: 'default' }
  if (agent.unsupported?.includes('win32')) return { ...unknown, reason: 'unsupported-runtime' }
  if (options.disabled?.has(agent.id)) return { ...unknown, reason: 'disabled' }
  const { file, ...result } = await findCommand(agent, options, probe)
  if (file && agent.required?.length) {
    for (const name of agent.required) {
      const dependency = { id: agent.id + '.' + name, command: name }
      const check = await findCommand(dependency, options, probe, win32.dirname(file))
      if (!check.file) return { status: 'missing', source: result.source, reason: 'missing-dependency' }
    }
  }
  return result
}

async function findCommand(agent, options, { accept, preferred, signal }, companionDir) {
  const { root, home, paths, suffixes, stat, overrides, env } = options
  const raw = companionDir ? null : overrides?.[agent.id] ?? null
  const unknown = { status: 'unknown', source: 'override', reason: 'unverified' }
  if (raw !== null && typeof raw !== 'string') return unknown
  const name = agent.command ?? agent.id
  const names = [name, ...(agent.aliases ?? [])]
  const command = raw?.trim()
  const program = command ? parseProgram(command, home) : name
  const source = command ? 'override' : 'default'
  const invalid = { status: 'invalid', source, reason: 'command-format' }
  if (!program) return invalid
  const extension = win32.extname(program).toLowerCase()
  if (extension && !executables.includes(extension)) return invalid
  // Diagnostics may inspect wrappers. Never start an arbitrary command from
  // Orca settings (e.g. an interpreter with extra options) for a version check.
  if (accept && !names.includes(win32.parse(program).name.toLowerCase())) return unknown
  let inaccessible = false
  async function check(file, location) {
    signal?.throwIfAborted()
    if (!localDrive(file) || (accept && file.includes(';'))) return
    try {
      const info = await stat(file)
      if (!info.isFile()) return
      if (!accept || await accept(file, info, location, agent.id)) return { status: 'found', source: location, file }
    } catch (error) {
      if (denied(error)) inaccessible = true
      if (location === 'override' && !missing(error) && !accept) throw error
    }
  }
  try {
    if (/[\\/:]/.test(program)) {
      if (!localDrive(program)) return unknown
      if (!extension) return invalid
      const path = win32.normalize(program)
      const found = await check(path, source)
      if (found) return found
      const stale = /\\\.vscode(?:-insiders)?\\extensions\\[^\\]+-\d[^\\]*\\/i.test(path)
      return { status: 'missing', source, reason: stale ? 'stale-extension' : 'missing-file' }
    }
    const key = 'YY_AGENT_' + agent.id.toUpperCase().replaceAll('-', '_') + '_PATH'
    const custom = !companionDir && env[key]?.trim().replace(/^"(.*)"$/, '$1')
    if (custom) {
      if (!localDrive(custom) || !names.includes(win32.parse(custom).name.toLowerCase()) ||
          (command && win32.parse(custom).name.toLowerCase() !== win32.parse(program).name.toLowerCase()) ||
          !executables.includes(win32.extname(custom).toLowerCase()) ||
          (extension && extension !== win32.extname(custom).toLowerCase())) return unknown
      return await check(win32.normalize(custom), 'override') ??
        { status: 'missing', source: 'override', reason: 'missing-file' }
    }

    const candidates = new Map(paths)
    if (companionDir) candidates.set(companionDir, 'default')
    if (home && localDrive(home)) {
      for (const dir of agent.locations ?? []) {
        const path = win32.join(home, dir)
        if (!candidates.has(path)) candidates.set(path, 'default')
      }
    }
    for (const [variable, relative] of Object.entries(agent.installDirs ?? {})) {
      if (env[variable] && localDrive(env[variable])) {
        const path = win32.join(env[variable], relative)
        if (!candidates.has(path)) candidates.set(path, 'default')
      }
    }
    // Only prefer a cached path within the current trusted search locations.
    // Never use the cache to introduce a directory or a new executable name.
    const files = []
    for (const executable of command ? [program] : names) {
      for (const [directory, location] of candidates) {
        for (const suffix of extension ? [''] : suffixes) {
          files.push({ file: win32.join(directory, executable + suffix), location: command ? 'override' : location })
        }
      }
    }
    const cached = preferred?.[agent.id]?.file
    const index = cached ? files.findIndex(item => item.file === cached) : -1
    if (index > 0) files.unshift(...files.splice(index, 1))
    for (const { file, location } of files) {
      const found = await check(file, location)
      if (found) return found
    }
    signal?.throwIfAborted()
    if (program.toLowerCase() === name || program.toLowerCase() === name + '.exe') {
      for await (const file of managedCopies(root, agent, stat)) {
        const found = await check(file, 'managed')
        if (found) return found
      }
      if (agent.discover && home && localDrive(home)) {
        for await (const file of agent.discover(options)) {
          const found = await check(file, 'default')
          if (found) return found
        }
      }
    }
    return { status: 'unknown', source, reason: inaccessible ? 'access' : 'not-on-path' }
  } catch (error) {
    return { status: 'unknown', source, reason: denied(error) ? 'access' : 'unverified' }
  }
}

export async function agentContext({
  env = process.env, appData = env.APPDATA, home = env.USERPROFILE,
  pathEnv = env.PATH ?? env.Path ?? '', pathExt = env.PATHEXT ?? '', stat = lstat,
} = {}) {
  const root = appData && isAbsolute(appData) && (process.platform !== 'win32' || localDrive(appData))
    ? join(appData, 'orca') : undefined
  let profile = 'unavailable', reason = 'unverified', settings
  if (root) {
    try {
      settings = await readCommands(root)
      profile = settings ? 'local-default' : 'missing'
    } catch (error) {
      if (denied(error)) reason = 'access'
    }
  }
  const paths = new Map()
  function add(path, source = 'default') {
    if (!path || !localDrive(path)) return
    const key = win32.normalize(path)
    if (!paths.has(key)) paths.set(key, source)
  }
  for (const entry of pathEnv.split(';')) add(entry.trim().replace(/^"(.*)"$/, '$1'), 'path')
  if (home && localDrive(home)) {
    for (const dir of ['.local/bin', 'AppData/Roaming/npm', 'AppData/Local/pnpm', '.volta/bin', '.bun/bin',
      '.asdf/shims', '.local/share/mise/shims', 'AppData/Local/Yarn/bin', '.fnm/aliases/default']) {
      add(win32.join(home, dir))
    }
  }
  if (appData && localDrive(appData)) {
    add(win32.join(appData, 'npm'))
    add(win32.join(appData, 'fnm/aliases/default'))
  }
  if (env.FNM_DIR && localDrive(env.FNM_DIR)) add(win32.join(env.FNM_DIR, 'aliases/default'))
  if (env.LOCALAPPDATA && localDrive(env.LOCALAPPDATA)) add(win32.join(env.LOCALAPPDATA, 'pnpm'))
  add(env.NPM_CONFIG_PREFIX)
  const suffixes = new Set([...pathExt.toLowerCase().split(';').filter(ext => executables.includes(ext)), ...executables])
  return { root, home, env, paths, suffixes, stat: localMetadata(stat), profile, reason, ...settings }
}

export async function inspectAgentCommands(options = {}) {
  const context = (options.platform ?? process.platform) === 'win32' ? await agentContext(options)
    : { profile: 'unsupported', reason: 'unverified' }
  const agents = await Promise.all(catalog.map(async agent => ({
    id: agent.id, name: agent.name,
    ...(context.overrides || (context.profile !== 'unsupported' && agent.unsupported?.includes('win32'))
      ? await findAgent(agent, context) :
      { status: 'unknown', source: 'default', reason: context.reason }),
  })))
  return { profile: context.profile, agents }
}
