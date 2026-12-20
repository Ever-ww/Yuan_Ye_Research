import { randomUUID } from 'node:crypto'
import { lstat, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

// Automation state never contains prompt text, evidence, API keys or conversations.
export async function regularText(path) {
  const stat = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!stat) return null
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024 || await realpath(path) !== resolve(path))
    throw Error('unsafe')
  return readFile(path, 'utf8')
}

export async function vaultFolder(data, ...names) {
  const path = join(await realpath(data), ...names)
  if (await realpath(path) !== path || !(await lstat(path)).isDirectory()) throw Error('unsafe')
  return path
}

export async function replaceGenerated(path, before, content) {
  if (before === content) return
  if (before === null) return writeFile(path, content, { flag: 'wx', mode: 0o600 })
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
    if (await regularText(path) !== before) throw Error('changed')
    await rename(temp, path)
  } finally {
    await unlink(temp).catch(() => {})
  }
}

export const localDate = (date = new Date()) => [
  date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'),
].join('-')

export function validDate(value) {
  return typeof value === 'string' && /^20\d\d-\d\d-\d\d$/.test(value) &&
    localDate(new Date(value + 'T12:00:00')) === value
}

export function nextDate(day) {
  const date = new Date(day + 'T12:00:00')
  date.setDate(date.getDate() + 1)
  return localDate(date)
}

// Each owner has a separate small journal. Never replace a file with a
// different schema, nor let a browser set a path or choose a worker.
export function journal(data, key, initial) {
  const path = join(data, '.yy-' + key + '.json')
  return {
    async read() {
      const text = await regularText(path)
      if (text === null) return { ...initial }
      const value = JSON.parse(text)
      if (value.schema !== key + '/1') throw Error('invalid-state')
      return value
    },
    async write(value) {
      const before = await regularText(path)
      if (before !== null && JSON.parse(before).schema !== key + '/1') throw Error('invalid-state')
      await replaceGenerated(path, before, JSON.stringify({ ...value, schema: key + '/1' }) + '\n')
    },
  }
}
