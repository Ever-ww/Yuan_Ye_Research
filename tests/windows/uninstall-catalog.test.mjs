import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../../scripts/uninstall-catalog.mjs', import.meta.url))
// Verify against the actual Skills initialization SQL, including any future
// schema changes. This test must never consult the user's own index.
const ddl = readFileSync(new URL('../../backend/src/skills/index.py', import.meta.url), 'utf8')
  .match(/db\.executescript\("""([\s\S]+?)"""\)/)[1]

function profile(t) {
  const base = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(base, 'yy-clean-index-'))
  t.after(() => {
    assert.equal(dirname(realpathSync.native(root)), base)
    rmSync(root, { recursive: true, force: true })
  })
  const skills = join(root, 'YY-Research', 'Skills')
  const path = join(skills, 'catalog.sqlite3')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^YY_.*_DATA$|^LOCALAPPDATA$/i.test(key)))
  env.LOCALAPPDATA = root
  function run(...args) {
    return spawnSync(process.execPath, ['--no-warnings', script, ...args], { windowsHide: true, env }).status
  }
  function db(action) {
    mkdirSync(skills, { recursive: true })
    const connection = new DatabaseSync(path)
    try { return action(connection) } finally { connection.close() }
  }
  function seed() {
    db(handle => handle.exec(ddl + `
      INSERT INTO prefs VALUES('seeded','1'), ('settings','{}'), ('snapshot','{}'), ('pages','4');
      INSERT INTO repos VALUES('org/repo','{}','{}');
      INSERT INTO entries VALUES('key','org/repo','SKILL.md','skill','a','category','v1');
      INSERT INTO pending VALUES('org/todo');
      INSERT INTO documents VALUES('sha',zeroblob(24000));
      INSERT INTO previews VALUES('org/repo','v1','','README.md','sha');
      INSERT INTO attachments VALUES('key','v1','{}');
    `))
  }
  return { root, path, skills, db, run, seed, env }
}

test('卸载按选项清理可再生预览和用户偏好，保留同步记录、索引、下载库和独立凭据', t => {
  for (const mode of ['--cache', '--settings', '--both']) {
    const { seed, run, skills, db } = profile(t)
    seed()
    mkdirSync(join(skills, 'library'))
    const retained = [join(skills, 'library', 'library.sqlite3'), join(skills, 'github.dat')]
    for (const file of retained) writeFileSync(file, 'keep')
    assert.equal(run(mode), 0)
    assert.equal(run(mode), 0)
    for (const file of retained) assert.equal(readFileSync(file, 'utf8'), 'keep')
    db(handle => {
      const count = table => handle.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n
      for (const table of ['documents', 'attachments', 'previews']) assert.equal(count(table), mode === '--settings' ? 1 : 0)
      for (const table of ['entries', 'repos', 'pending']) assert.equal(count(table), 1)
      assert.deepEqual(handle.prepare('SELECT key FROM prefs ORDER BY key').all().map(row => row.key),
        mode === '--cache' ? ['pages', 'seeded', 'settings', 'snapshot'] : ['pages', 'seeded', 'snapshot'])
      assert.deepEqual(handle.prepare('PRAGMA foreign_key_check').all(), [])
    })
  }
})

test('卸载不新建缺失的数据库，不接受路径，不改动隔离环境、同名异库或额外触发器', t => {
  const { run, db, path, env, skills } = profile(t)
  assert.equal(run('--cache'), 0)
  assert.equal(existsSync(skills), false)
  assert.equal(run('--both', path), 2)
  assert.equal(run('--clear'), 2)
  db(handle => handle.exec("CREATE TABLE documents(body TEXT); INSERT INTO documents VALUES('keep')"))
  assert.equal(run('--both'), 1)
  assert.equal(db(handle => handle.prepare('SELECT body FROM documents').get().body), 'keep')
  const valid = profile(t)
  valid.seed()
  for (const key of ['YY_WRITE_DATA', 'YY_SKILLS_DATA', 'YY_SHARED_SKILLS_DATA', 'YY_NOTE_DATA']) {
    valid.env[key] = env.LOCALAPPDATA
    assert.equal(valid.run('--both'), 1)
    delete valid.env[key]
  }
  valid.db(handle => handle.exec('CREATE TRIGGER altered AFTER DELETE ON documents BEGIN DELETE FROM prefs; END;'))
  assert.equal(valid.run('--both'), 1)
  valid.db(handle => {
    assert.equal(handle.prepare('SELECT COUNT(*) AS n FROM documents').get().n, 1)
    assert.equal(handle.prepare('SELECT COUNT(*) AS n FROM prefs').get().n, 4)
  })
})

test('卸载拒绝链接目录、硬链接库及链接旁文件', t => {
  const p = profile(t)
  p.seed()
  const linked = profile(t)
  mkdirSync(dirname(linked.skills))
  symlinkSync(p.skills, linked.skills, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(linked.run('--both'), 1)
  const outside = join(p.root, 'other')
  writeFileSync(outside, 'keep')
  linkSync(outside, p.path + '-wal')
  assert.equal(p.run('--both'), 1)
  assert.equal(readFileSync(outside, 'utf8'), 'keep')
  const hard = profile(t)
  hard.seed()
  linkSync(hard.path, join(hard.root, 'copy'))
  assert.equal(hard.run('--both'), 1)
})
