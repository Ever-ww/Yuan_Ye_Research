import { lstat, readFile, readdir } from 'node:fs/promises'
import { isAbsolute, join, win32 } from 'node:path'
import { pathToFileURL } from 'node:url'

const catalog = [
  { id: 'codex', name: 'Codex' },
  { id: 'claude', name: 'Claude Code' },
  { id: 'gemini', name: 'Gemini CLI' },
]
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

// Query just the three launch overrides. Never load the settings document into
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
      const path = `'$.agentCmdOverrides.${id}'`
      return `CASE coalesce(json_type(payload, ${path}), 'null')
        WHEN 'null' THEN NULL WHEN 'text' THEN json_extract(payload, ${path}) ELSE 0 END AS ${id}`
    })
    const row = db.prepare(`SELECT ${fields.join(', ')} FROM profile_state_documents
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
    return row
  } finally {
    db.close()
  }
}

// Orca-managed releases have a completion receipt. Ignore partial downloads,
// receipts for other platforms, and any member outside the version directory.
async function hasManagedCopy(root, id, stat) {
  if (id === 'gemini') return false
  const directory = join(root, 'agent-runtimes', id)
  const executable = id === 'codex' ? 'bin/codex.exe' : 'claude.exe'
  try {
    if (!(await stat(directory)).isDirectory()) return false
    for (const entry of await readdir(directory, { withFileTypes: true })) {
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
        if (complete) return true
      } catch (error) {
        if (denied(error)) throw error
      }
    }
  } catch (error) {
    if (!missing(error)) throw error
  }
  return false
}

function parseProgram(command, home) {
  const first = /^(?:"([^"]+)"|'([^']+)'|([^\s'"]+))(?=\s|$)/.exec(command)
  if (!first || /[\0\r\n$\x60|<>]/.test(command) || /[&;(){}[\]*?!]/.test(command.slice(first[0].length))) return
  const program = first[1] || first[2] || first[3]
  if (/[?*[\]]|^%[^%]+%|^\w+=/.test(program) || (first[3] && /[&;(){}!]/.test(program))) return
  return /^~[\\/]/.test(program) && home ? win32.join(home, program.slice(2)) : program
}

async function inspectOne(id, raw, options) {
  const { root, home, paths, suffixes, stat } = options
  const unknown = { status: 'unknown', source: 'override', reason: 'unverified' }
  if (raw !== null && typeof raw !== 'string') return unknown
  const command = raw?.trim()
  const source = command ? 'override' : 'default'
  const invalid = { status: 'invalid', source, reason: 'command-format' }
  const program = command ? parseProgram(command, home) : id
  if (!program) return invalid
  try {
    if (/[\\/:]/.test(program)) {
      if (!localDrive(program)) return unknown
      if (!executables.includes(win32.extname(program).toLowerCase())) return invalid
      const path = win32.normalize(program)
      try {
        if ((await stat(path)).isFile()) return { status: 'found', source }
      } catch (error) {
        if (!missing(error)) throw error
      }
      const stale = /\\\.vscode(?:-insiders)?\\extensions\\[^\\]+-\d[^\\]*\\/i.test(path)
      return { status: 'missing', source, reason: stale ? 'stale-extension' : 'missing-file' }
    }
    const extension = win32.extname(program).toLowerCase()
    if (extension && !executables.includes(extension)) return invalid
    let inaccessible = false
    for (const [directory, location] of paths) {
      for (const suffix of extension ? [''] : suffixes) {
        const path = win32.join(directory, program + suffix)
        if (!localDrive(path)) continue
        try {
          if ((await stat(path)).isFile()) {
            return { status: 'found', source: command ? 'override' : location }
          }
        } catch (error) {
          if (denied(error)) inaccessible = true
        }
      }
    }
    if (!command && await hasManagedCopy(root, id, stat)) return { status: 'found', source: 'managed' }
    // Orca can also consult its own launch environment and version-manager locations.
    return { status: 'unknown', source, reason: inaccessible ? 'access' : 'not-on-path' }
  } catch (error) {
    return { status: 'unknown', source, reason: denied(error) ? 'access' : 'unverified' }
  }
}

export async function inspectAgentCommands({
  platform = process.platform, appData = process.env.APPDATA, home = process.env.USERPROFILE,
  pathEnv = process.env.PATH ?? '', pathExt = process.env.PATHEXT ?? '', stat = lstat,
} = {}) {
  const unavailable = (profile, reason = 'unverified') => ({
    profile, agents: catalog.map(agent => ({ ...agent, status: 'unknown', source: 'default', reason })),
  })
  if (platform !== 'win32') return unavailable('unsupported')
  if (!appData || !isAbsolute(appData) || (process.platform === 'win32' && !localDrive(appData))) {
    return unavailable('unavailable')
  }
  const root = join(appData, 'orca')
  let overrides
  try {
    overrides = await readCommands(root)
  } catch (error) {
    return unavailable('unavailable', denied(error) ? 'access' : 'unverified')
  }
  if (!overrides) return unavailable('missing')
  const paths = new Map()
  for (const entry of pathEnv.split(';')) {
    const path = entry.trim().replace(/^"(.*)"$/, '$1')
    if (localDrive(path)) paths.set(win32.normalize(path), 'path')
  }
  // Common Windows directories also checked by Orca before trying its managed copy.
  if (home && localDrive(home)) {
    for (const dir of ['.local/bin', 'AppData/Local/Programs/OpenAI/Codex/bin', 'AppData/Roaming/npm', 'AppData/Local/pnpm']) {
      const path = win32.join(home, dir)
      if (!paths.has(path)) paths.set(path, 'default')
    }
  }
  const suffixes = new Set([...pathExt.toLowerCase().split(';').filter(ext => executables.includes(ext)), ...executables])
  const options = { root, home, paths, suffixes, stat: localMetadata(stat) }
  const agents = await Promise.all(catalog.map(async agent => ({
    ...agent, ...await inspectOne(agent.id, overrides[agent.id], options),
  })))
  return { profile: 'local-default', agents }
}
