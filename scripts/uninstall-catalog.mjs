import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

// The native uninstaller stops YY first. Never follow a relocated profile,
// directory junction, hard link or SQLite sidecar pointing outside this catalog.
function regular(path, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (realpathSync.native(path) !== path ||
      (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) throw Error('unsafe')
  return true
}

function catalogPath() {
  const base = process.env.LOCALAPPDATA
  if (!base || !isAbsolute(base) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(base)) ||
      Object.keys(process.env).some(key => /^YY_.*_DATA$/i.test(key) && process.env[key])) throw Error('profile')
  const root = resolve(base, 'YY-Research')
  const skills = join(root, 'Skills')
  const path = join(skills, 'catalog.sqlite3')
  if (!regular(resolve(base), true) || !regular(root, true) || !regular(skills, true) || !regular(path)) return
  for (const suffix of ['-wal', '-shm', '-journal']) regular(path + suffix)
  return path
}

// Signature of the actual seven tables and index from skills/index.py, tested
// against its CREATE statements. Reject other schemas, triggers and views.
function verify(db) {
  const rows = db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name').all()
  const schema = rows.map(row => row.sql.replace(/\s+/g, ' ')).join('\n')
  if (createHash('sha256').update(schema).digest('hex') !==
      '0b40f5f6d326107f1aaa45f5703b5865c101fae4b448683dc9da5637ae592592' ||
      db.prepare("SELECT value FROM prefs WHERE key='seeded'").get()?.value !== '1') throw Error('foreign')
}

async function cleanup(mode) {
  const path = catalogPath()
  if (!path) return
  const { DatabaseSync } = await import('node:sqlite')
  const check = new DatabaseSync(path, { readOnly: true })
  try {
    check.exec('PRAGMA trusted_schema=OFF')
    verify(check)
  } finally { check.close() }

  if (catalogPath() !== path) throw Error('changed')
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; BEGIN IMMEDIATE')
    verify(db)
    // Same cache boundary as POST /api/skills/cache/clear. Delete preview
    // mappings first to avoid a full foreign-key scan for every document.
    if (mode !== '--settings') db.exec('DELETE FROM previews; DELETE FROM documents; DELETE FROM attachments')
    if (mode !== '--cache') db.exec("DELETE FROM prefs WHERE key='settings'")
    db.exec('COMMIT')
    if (mode !== '--settings' && db.prepare('PRAGMA freelist_count').get().freelist_count > 0) db.exec('VACUUM')
  } finally { db.close() } // Closing rolls back any uncommitted changes.
}

const mode = process.argv[2]
if (process.argv.length !== 3 || !['--cache', '--settings', '--both'].includes(mode)) process.exitCode = 2
else await cleanup(mode).catch(() => { process.exitCode = 1 })
