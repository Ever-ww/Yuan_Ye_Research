import assert from 'node:assert/strict'
import { appendFile, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { diaryBinding } from '../../backend/src/note/diary-binding.mjs'

async function fixture(t) {
  const base = await realpath(tmpdir())
  const root = await mkdtemp(join(base, 'yy-diary-bind-'))
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), base)
    await rm(root, { recursive: true, force: true })
  })
  const bot = { name: '小记', id: 'test-bot', folder: 'local-notes', hostId: 'local' }
  const data = join(root, '测试 笔记库')
  const home = join(root, bot.folder)
  await mkdir(home)
  const skillsDir = join(home, 'skills')
  const folder = join(skillsDir, 'yy-agent-diary')
  const file = join(folder, 'SKILL.md')
  const own = { skillsDir, skills: [], agentOnly: [] }
  const transport = { async call(method, args) {
    assert.equal(method, 'bots.skillProjects.scan')
    assert.deepEqual(args, { botId: bot.id, repoIds: [] })
    return { own }
  } }
  const run = (action, fields) => diaryBinding({ transport, bot, data, root, ...fields }, action)
  return { bot, run, root, home, own, skillsDir, folder, file, data }
}

test('小记日记技能只写本 Bot 的入口，检测只读，反复启停不改用户或源文件', async t => {
  const { run, home, own, folder, file, data } = await fixture(t)
  assert.deepEqual(await run(), { state: 'disconnected' })
  assert.deepEqual(await readdir(home), [])
  assert.deepEqual(await run('install'), { state: 'connected', changed: true })
  const text = await readFile(file, 'utf8')
  assert.ok(text.startsWith('---\nname: yy-agent-diary\n'))
  assert.match(text, /plan.*已启用/)
  for (const part of [JSON.stringify(data), JSON.stringify(process.execPath), 'SKILL.md', 'diary.mjs'])
    assert.ok(text.includes(part))
  own.skills = [{ name: 'yy-agent-diary', folder }]
  assert.deepEqual(await run('install'), { state: 'connected' })
  assert.deepEqual(await run('remove'), { state: 'disconnected', changed: true })
  own.skills = []
  assert.deepEqual(await run('remove'), { state: 'disconnected' })
  assert.equal((await run('install')).state, 'connected')
  assert.equal(await readFile(file, 'utf8'), text)
  const extra = join(folder, '用户说明.md')
  await writeFile(extra, '保留')
  assert.equal((await run('remove')).state, 'disconnected')
  assert.equal(await readFile(extra, 'utf8'), '保留')
  assert.deepEqual(await readdir(folder), ['用户说明.md'])
})

test('日记技能拒绝同名、其他库、手写改动、硬链接和缺失的宿主响应', async t => {
  const { own, run, file, data, root } = await fixture(t)
  own.agentOnly = [{ name: 'YY-AGENT-DIARY' }]
  assert.equal((await run('install')).state, 'conflict')
  own.agentOnly = []
  own.skills = [{ name: 'yy-agent-diary', folder: root }]
  assert.equal((await run('install')).state, 'conflict')
  own.skills = []
  assert.equal((await run('install', { transport: { call: async () => ({}) } })).state, 'unavailable')
  assert.equal((await run('install')).state, 'connected')
  assert.equal((await run('remove', { data: data + '2' })).state, 'conflict')
  const other = join(root, '硬链接.md')
  await link(file, other)
  assert.equal((await run('remove')).state, 'conflict')
  await rm(other)
  await appendFile(file, '人工修改')
  for (const action of ['status', 'install', 'remove'])
    assert.equal((await run(action)).state, 'conflict')
  assert.ok((await readFile(file, 'utf8')).endsWith('人工修改'))
})

test('日记技能拒绝非小记、其他工作区、路径穿越和目录链接', async t => {
  const { run, root, own, skillsDir, bot, folder } = await fixture(t)
  for (const changes of [{ name: '小编' }, { hostId: 'ssh' }, { folder: '../escape' }])
    assert.equal((await run('install', { bot: { ...bot, ...changes } })).state, 'conflict')
  const other = join(root, '其他')
  await mkdir(other)
  own.skillsDir = other
  assert.equal((await run('install')).state, 'conflict')
  own.skillsDir = skillsDir
  await mkdir(skillsDir)
  await symlink(other, folder, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal((await run('install')).state, 'conflict')
  assert.equal((await run('remove')).state, 'conflict')
  assert.deepEqual(await readdir(other), [])
})
