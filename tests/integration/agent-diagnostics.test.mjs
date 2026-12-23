import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { inspectAgentCommands } from '../../backend/src/orca/agent-diagnostics.mjs'

// The backend remains usable on Node builds without the experimental sqlite module.
const { DatabaseSync } = await import('node:sqlite').catch(() => ({}))
const sqliteTest = DatabaseSync ? test : test.skip
const old = 'C:\\Users\\tester\\\\.vscode\\extensions\\openai.chatgpt-26.1201.41126-win32-x64\\bin\\windows-x86_64\\codex.exe'
const current = old.replace('1201.41126', '1209.32027').replace('tester\\\\', 'tester\\')

async function tempRoot(t, beforeRemove) {
  const appData = await mkdtemp(join(tmpdir(), 'YY test # '))
  t.after(async () => {
    beforeRemove?.()
    await rm(appData, { recursive: true, force: true })
  })
  return appData
}

async function fixture(t, overrides) {
  let writer
  const close = () => {
    writer?.close()
    writer = undefined
  }
  const appData = await tempRoot(t, close)
  const directory = join(appData, 'orca', 'profiles', 'local-default')
  await mkdir(directory, { recursive: true })
  const file = join(directory, 'profile-state.db')
  writer = new DatabaseSync(file)
  writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY, payload TEXT)')
  const save = commands => writer.prepare("INSERT OR REPLACE INTO profile_state_documents VALUES ('settings', ?)").run(
    JSON.stringify({ agentCmdOverrides: commands, agentDefaultEnv: { codex: { SECRET: 'do-not-disclose' } } }))
  save(overrides)
  const checked = []
  const files = new Set()
  const stat = async path => {
    if (path.startsWith(appData) || appData.startsWith(path)) return lstat(path)
    checked.push(path)
    if (/blocked/i.test(path)) throw Object.assign(new Error('private path'), { code: 'EACCES' })
    if (path === 'C:\\junction') return { isSymbolicLink: () => true }
    if (/\.(exe|cmd|com|bat)$/i.test(path) && !files.has(path)) {
      throw Object.assign(new Error('file absent'), { code: 'ENOENT' })
    }
    return { isSymbolicLink: () => false, isFile: () => files.has(path) }
  }
  const inspect = (extra = {}) => inspectAgentCommands({
    env: {}, appData, platform: 'win32', home: 'C:\\Users\\tester', pathEnv: 'C:\\bin',
    pathExt: '.PS1;.EXE;.CMD', stat, ...extra,
  })
  return { appData, writer, close, file, directory, save, checked, files, inspect }
}

test('不支持的平台、缺失配置和损坏的配置保守处理，不创建新数据库', async t => {
  const appData = await tempRoot(t)
  const inspect = platform => inspectAgentCommands({ platform, appData })
  assert.equal((await inspect('linux')).profile, 'unsupported')
  assert.equal((await inspect('win32')).profile, 'missing')
  assert.deepEqual(await readdir(appData), [])
  const directory = join(appData, 'orca', 'profiles', 'local-default')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'profile-state.db'), 'corrupt test data')
  const result = await inspect('win32')
  assert.equal(result.profile, 'unavailable')
  assert.ok(result.agents.every(agent => agent.status === 'unknown'))
})

sqliteTest('优先核对后台实际覆盖值，保留已提交 WAL，重置后即时回退到 PATH', async t => {
  const f = await fixture(t, { codex: old, claude: '"C:\\Apps & Tools\\claude.exe" --flag abc', gemini: 'gemini' })
  f.files.add('C:\\bin\\codex.exe').add('C:\\Apps & Tools\\claude.exe')
  const before = await f.inspect()
  assert.equal(before.profile, 'local-default')
  assert.equal(before.agents.length, 47)
  assert.deepEqual(before.agents.slice(0, 3), [
    { id: 'codex', name: 'Codex', status: 'missing', source: 'override', reason: 'stale-extension' },
    { id: 'claude', name: 'Claude Code', status: 'found', source: 'override' },
    { id: 'gemini', name: 'Gemini CLI', status: 'unknown', source: 'override', reason: 'not-on-path' },
  ])
  assert.doesNotMatch(JSON.stringify(before), /26\.1201|tester|abc|do-not-disclose|[\\:]{2}|--flag/)
  assert.equal(f.checked.includes('C:\\bin\\codex.exe'), false)
  f.files.add(current)
  f.save({ codex: '"' + current + '" --quiet' })
  assert.equal((await f.inspect()).agents[0].status, 'found')
  f.save({})
  f.writer.exec('BEGIN')
  f.save({ codex: old })
  assert.deepEqual((await f.inspect()).agents[0], { id: 'codex', name: 'Codex', status: 'found', source: 'path' })
  f.writer.exec('ROLLBACK')
})

sqliteTest('关闭的 WAL 库只读检查不生成副文件，不修改主库，拒绝缺失字段和损坏 JSON', async t => {
  const f = await fixture(t, {})
  f.writer.exec("UPDATE profile_state_documents SET payload='broken'")
  assert.equal((await f.inspect()).profile, 'unavailable')
  f.save(undefined)
  assert.equal((await f.inspect()).profile, 'unavailable')
  f.save({ codex: 'C:\\old\\codex.exe' })
  f.close()
  const bytes = await readFile(f.file)
  assert.equal((await f.inspect()).agents[0].reason, 'missing-file')
  assert.deepEqual(await readFile(f.file), bytes)
  assert.deepEqual(await readdir(f.directory), ['profile-state.db'])
  await writeFile(f.file + '-wal', 'transition')
  assert.equal((await f.inspect()).profile, 'unavailable')
})

sqliteTest('拒绝不合法的启动命令，不附带用户参数、不执行命令、不访问网络路径', async t => {
  const f = await fixture(t, { codex: '"C:\\My Tools\\codex.exe', claude: 'C:\\Tools\\claude.ps1', gemini: 'TOKEN=x gemini' })
  assert.ok((await f.inspect()).agents.slice(0, 3).every(a => a.status === 'invalid' && a.reason === 'command-format'))
  f.save({ codex: 'C:\\Program Files\\codex.exe', claude: 'claude | tool', gemini: '$env:HOME\\gemini.exe' })
  assert.ok((await f.inspect()).agents.slice(0, 3).every(a => a.status === 'invalid'))
  f.save({ codex: '\\\\server\\share\\private.exe', claude: '//server/share/private.cmd', gemini: 'C:\\junction\\gemini.exe' })
  assert.ok((await f.inspect()).agents.every(a => a.status === 'unknown'))
  assert.deepEqual(f.checked.filter(path => !/^[A-Z]:\\/.test(path) || /private|junction\\/i.test(path)), [])
  f.save({ codex: '"C:\\blocked\\codex.exe"', claude: '~\\bin\\claude.exe', gemini: 'gemini.cmd --key fake-value' })
  f.files.add('C:\\Users\\tester\\bin\\claude.exe').add('D:\\tool path\\gemini.cmd')
  const results = await f.inspect({ pathEnv: '\\\\server\\share;D:relative;"D:\\tool path"' })
  assert.deepEqual(results.agents.slice(0, 3).map(a => a.reason || a.status), ['access', 'found', 'found'])
  assert.ok(f.checked.every(path => /^[CD]:\\/.test(path)))
  assert.doesNotMatch(JSON.stringify(results), /fake-value|private|blocked/)
})

sqliteTest('默认命令检查桌面端常用安装目录，异常字段与相对路径不猜测可用性', async t => {
  const f = await fixture(t, { codex: {}, claude: '.\\claude.exe' })
  f.files.add('C:\\bin\\codex.exe').add('C:\\Users\\tester\\AppData\\Roaming\\npm\\gemini.cmd')
  const { agents } = await f.inspect()
  assert.ok(agents.slice(0, 2).every(agent => agent.status === 'unknown' && agent.source === 'override'))
  assert.deepEqual(agents[2], { id: 'gemini', name: 'Gemini CLI', source: 'default', status: 'found' })
})

sqliteTest('只识别匹配安装记录的本机 Orca 托管运行时，PATH 未找到不推断未安装', async t => {
  const f = await fixture(t, {})
  const folder = join(f.appData, 'orca', 'agent-runtimes', 'codex', '0.10.2')
  await mkdir(join(folder, 'bin'), { recursive: true })
  await writeFile(join(folder, 'bin', 'codex.exe'), 'fake')
  assert.ok((await f.inspect()).agents.every(a => a.status === 'unknown'))
  await writeFile(join(folder, '.install-complete.json'), JSON.stringify({
    version: '0.10.2', releaseId: 'f'.repeat(64), platform: 'win32', arch: process.arch,
    members: [{ path: 'bin/codex.exe', bytes: 4 }],
  }))
  assert.deepEqual((await f.inspect()).agents[0], { id: 'codex', name: 'Codex', source: 'managed', status: 'found' })
  f.save({ codex: old })
  assert.equal((await f.inspect()).agents[0].reason, 'stale-extension')
  f.save({})
  await writeFile(join(folder, 'bin', 'codex.exe'), 'bad')
  assert.equal((await f.inspect()).agents[0].status, 'unknown')
})
