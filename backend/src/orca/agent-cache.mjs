import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const limit = 64 * 1024

function localPath(path) {
  return typeof path === 'string' && /^[a-z]:[\\/]/i.test(path) &&
    !/[:*?;"<>|\x00-\x1f]/.test(path.slice(2)) &&
    !/[\\/](?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[.\\/]|$)/i.test(path) &&
    !/[. ](?:[\\/]|$)/.test(path)
}

// Check every ancestor before opening a file or creating either YY directory.
async function location(local, create) {
  if (process.platform !== 'win32' || !localPath(local)) return
  let dir = local.slice(0, 3)
  for (const name of local.slice(3).split(/[\\/]+/).filter(Boolean)) {
    dir = join(dir, name)
    if (!(await lstat(dir)).isDirectory()) return
  }
  for (const name of ['YY-Research', 'AgentCache']) {
    dir = join(dir, name)
    if (create) await mkdir(dir).catch(error => { if (error.code !== 'EEXIST') throw error })
    if (!(await lstat(dir)).isDirectory()) return
  }
  const path = join(dir, 'paths.json')
  const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (info && (!info.isFile() || info.nlink !== 1 || info.size > limit)) return
  if (info || create) return path
}

// Hints only. The launcher independently matches each file against its own
// candidates. Keep commands, CLI output and unrelated settings out of storage.
function hints(records) {
  const result = {}
  if (records && typeof records === 'object' && !Array.isArray(records)) {
    for (const [id, entry] of Object.entries(records)) {
      if (!/^[a-z][\w.-]{0,63}$/i.test(id) || Object.hasOwn(Object.prototype, id)) continue
      if (localPath(entry?.file) && typeof entry.stamp === 'string' && entry.stamp.length) {
        result[id] = { file: entry.file, stamp: entry.stamp }
      }
    }
  }
  return result
}

export async function loadAgentCache(localAppData) {
  try {
    const path = await location(localAppData, false)
    if (!path) return {}
    const handle = await open(path, 'r')
    try {
      const bytes = Buffer.alloc(limit + 1)
      const { bytesRead } = await handle.read(bytes)
      if (bytesRead <= limit) return hints(JSON.parse(bytes.toString('utf8', 0, bytesRead)))
    } finally { await handle.close() }
  } catch { /* A cache miss triggers independent discovery. */ }
  return {}
}

export async function saveAgentCache(localAppData, records) {
  try {
    const value = JSON.stringify(hints(records))
    if (Buffer.byteLength(value) > limit) return false
    const path = await location(localAppData, true)
    if (!path) return false
    const temp = path + '.' + randomUUID() + '.tmp'
    const handle = await open(temp, 'wx', 0o600)
    try {
      try { await handle.writeFile(value) } finally { await handle.close() }
      await rename(temp, path)
      return true
    } catch {
      await unlink(temp).catch(() => {})
    }
  } catch { /* A read-only profile must not block launch. */ }
  return false
}
