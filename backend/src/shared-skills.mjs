import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { skillPaths } from './skill-paths.mjs'

// Only explicitly enabled, unmodified snapshots enter a chat turn. Translation
// can request verified SKILL.md text without granting file access.
async function verified(root, consumer, row, asText) {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(row.name) || !/^[a-f0-9]{64}$/.test(row.version) ||
      row.name === 'yy-note-read' ||
      (consumer === 'note' && ['notediscovery-markdown', 'yy-agent-diary'].includes(row.name))) return
  const folder = join(root, consumer, row.version)
  let content
  const hashes = new Map(Object.entries(JSON.parse(row.digests)))
  if (!hashes.has('SKILL.md') || hashes.size > 180) return
  const stack = ['']
  let count = 0, remaining = 24 * 1024 * 1024
  while (stack.length) {
    const directory = stack.pop()
    const parent = join(folder, directory)
    if (!(await lstat(parent)).isDirectory() || await realpath(parent) !== resolve(parent)) return
    for (const item of await readdir(parent, { withFileTypes: true })) {
      if (++count > 4096 || item.name.startsWith('.') || item.isSymbolicLink()) return
      const key = directory + item.name
      if (item.isDirectory()) {
        // Match the Python binding check, including unexpected empty folders.
        if (![...hashes.keys()].some(path => path.startsWith(key + '/'))) return
        stack.push(key + '/')
        continue
      }
      const file = join(parent, item.name)
      const stat = await lstat(file)
      if (!hashes.has(key) || !stat.isFile() || stat.nlink !== 1 || (remaining -= stat.size) < 0) return
      const data = await readFile(file)
      if (createHash('sha256').update(data).digest('hex') !== hashes.get(key)) return
      if (asText && key === 'SKILL.md') content = new TextDecoder('utf-8', { fatal: true }).decode(data)
      hashes.delete(key)
    }
  }
  if (!hashes.size) return [row.name, asText ? content : join(folder, 'SKILL.md')]
}

export async function enabledSkills(root, consumer = 'note', asText = false) {
  if (!root || !['note','finder','explain','translate'].includes(consumer)) return {}
  try {
    const path = join(root, 'library.sqlite3')
    const stat = await lstat(path)
    if (!stat.isFile() || stat.nlink !== 1 || await realpath(path) !== resolve(path)) return {}
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path, { readOnly: true })
    let rows
    try {
      db.exec('PRAGMA trusted_schema = OFF')
      rows = db.prepare('SELECT name, version, digests FROM skill_bindings WHERE consumer=? ORDER BY name LIMIT 12').all(consumer)
    } finally {
      db.close()
    }
    const skills = []
    for (const row of rows) {
      const entry = await verified(root, consumer, row, asText).catch(() => null)
      if (entry) skills.push(entry)
    }
    return Object.fromEntries(skills)
  } catch {
    // A stopped or damaged optional catalog must not block ordinary chat.
    return {}
  }
}

// The legacy Note entry point uses enabledSkills(root) directly. Bot callers
// must supply a consumer or they would accidentally inherit Note permissions.
export const botSkills = consumer => enabledSkills(skillPaths().library, consumer ?? '')
export const botSkillTexts = consumer => enabledSkills(skillPaths().library, consumer ?? '', true)
