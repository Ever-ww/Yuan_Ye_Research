import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { noteCatalog } from '../../backend/src/note/agent-orca.mjs'
import { journal } from '../../backend/src/note/automation-files.mjs'
import { createNoteAutomations } from '../../backend/src/note/automations.mjs'
import { diaryBinding } from '../../backend/src/note/diary-binding.mjs'
import { createMarkdownInstaller } from '../../backend/src/note/markdown-binding.mjs'
import { diaryIndex } from '../../backend/src/note/skills/yy-agent-diary/scripts/diary.mjs'
import { workspaceEvents } from '../../backend/src/workspace.mjs'

async function fixture(t) {
  const base = await realpath(tmpdir())
  const root = await mkdtemp(join(base, 'yy-md-bind-'))
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), base)
    await rm(root, { recursive: true, force: true })
  })
  const data = join(root, '测试 笔记库')
  const bot = { name: '小记', agent: 'codex', id: 'test-bot', folder: 'note-bot', hostId: 'local', createdAt: Date.now() }
  const home = join(root, bot.folder)
  await mkdir(home)
  const own = { skillsDir: join(home, 'skills'), skills: [], agentOnly: [] }
  const file = join(own.skillsDir, 'notediscovery-markdown', 'SKILL.md')
  const bots = [bot]
  let scans = 0
  const transport = {
    creationOptions: async () => ({ agents: [] }),
    async call(method, args) {
      switch (method) {
        case 'bots.list': return { botsEnabled: true, bots }
        case 'preflight.installedAgents': return { agents: ['codex'] }
        case 'settings.getAgentLaunch': return { settings: {} }
        case 'bots.agentChoices': return { newChatAgents: [{ agent: 'codex' }] }
        case 'bots.skillProjects.scan':
          scans++
          assert.deepEqual(args, { botId: bot.id, repoIds: [] })
          return { own }
        default: throw Error(method)
      }
    },
  }
  return { data, root, home, own, file, bot, bots, transport, scans: () => scans,
    ensureMarkdown: createMarkdownInstaller(data, root) }
}

test('小记初始化时独立安装 Markdown 技能，未创建或重名时不写入，日报开关只管理日记', async t => {
  const session = await fixture(t)
  const { data, home, own, file, bot, bots, transport, ensureMarkdown } = session
  await mkdir(join(data, '个人笔记', 'Agent日记'), { recursive: true })
  await diaryIndex(data)
  await journal(data, 'automations', {}).write({ initialized: true, papers: false, enabled: false, time: '22:00' })
  bots.length = 0
  const automation = await createNoteAutomations({
    data, ensureMarkdown, events: workspaceEvents(), getTransport: async () => transport,
    cron: { status: async () => ({ state: 'ready', enabled: false, scheduled: false }), busy: () => false },
  })
  t.after(() => automation.close())
  assert.equal((await automation.status()).bot, 'missing')
  bots.push(bot, { ...bot, id: 'other' })
  assert.equal((await automation.status()).bot, 'conflict')
  assert.deepEqual(await readdir(home), [])
  assert.equal(session.scans(), 0)
  bots.pop()
  automation.refreshBot()
  await t.waitFor(async () => assert.match(await readFile(file, 'utf8'), /^---\nname: NoteDiscovery-markdown\n/))
  const state = await automation.status()
  assert.equal(state.bot, 'ready')
  assert.equal(state.papers, false)
  assert.equal(state.diary.enabled, false)
  assert.deepEqual(await readdir(own.skillsDir), ['notediscovery-markdown'])
  const markdown = await readFile(file, 'utf8')
  assert.ok(markdown.includes(JSON.stringify(data)))
  for (const term of ['AGENTS.md', '## 摘要', 'read_id', 'YY:小记 Wiki', '[[论文/', 'tags:', '反链'])
    assert.ok(markdown.includes(term))
  assert.match(markdown, /### 英文原文.*每行以 `> ` 开头.*逐字摘录[^\n]*\n +- `### 中文解读[^\n]*\n +- `### 适用范围/)
  assert.match(markdown, /## 摘要`（中文）/)
  assert.doesNotMatch(markdown, /diary\.mjs/)
  own.skills.push({ name: 'NoteDiscovery-markdown', folder: dirname(file) })
  assert.equal((await diaryBinding(session, 'install')).state, 'connected')
  assert.equal((await diaryBinding(session, 'remove')).state, 'disconnected')
  assert.equal(await readFile(file, 'utf8'), markdown)
})

test('已有小记并发检测只安装一次，设置页不返回路径，升级仅替换同 Bot 同库未被改写的副本', async t => {
  const session = await fixture(t)
  const { transport, ensureMarkdown, file, data, root, bot } = session
  const results = await Promise.all([ensureMarkdown(session), ensureMarkdown(session, true)])
  assert.deepEqual(results, [{ state: 'connected' }, { state: 'connected' }])
  assert.equal(session.scans(), 1)
  const original = await readFile(file, 'utf8')
  const body = '---\nname: NoteDiscovery-markdown\n---\n旧版\n'
  const digest = createHash('sha256').update(JSON.stringify([bot.id, data, body])).digest('hex')
  const old = body + '\n<!-- YY:notediscovery-markdown:v1 ' + digest + ' -->\n'
  await writeFile(file, old)
  assert.equal((await createMarkdownInstaller(data + '2', root)(session)).state, 'conflict')
  bot.id = 'new-bot'
  assert.equal((await ensureMarkdown(session)).state, 'conflict')
  assert.equal(await readFile(file, 'utf8'), old)
  bot.id = 'test-bot'
  const result = await noteCatalog(transport, ensureMarkdown)
  assert.deepEqual(result.markdown, { state: 'connected' })
  assert.ok(!JSON.stringify(result).includes(bot.folder))
  assert.ok(!JSON.stringify(result).includes(JSON.stringify(data).slice(1, -1)))
  assert.equal(await readFile(file, 'utf8'), original)
  await appendFile(file, '人工修订')
  const conflict = await noteCatalog(transport, ensureMarkdown)
  assert.equal(conflict.state, 'ready')
  assert.equal(conflict.markdown.state, 'conflict')
  assert.match(conflict.markdown.hint, /保留原文件/)
  assert.equal(await readFile(file, 'utf8'), original + '人工修订')
})

test('小记自有技能与 Harness 同名条目、异常目录或 Orca 扫描故障互不覆盖', async t => {
  const session = await fixture(t)
  const { own, root, home, transport, ensureMarkdown } = session
  own.agentOnly.push({ name: 'NoteDiscovery-markdown' })
  assert.equal((await ensureMarkdown(session)).state, 'conflict')
  own.agentOnly = []
  own.skillsDir = root
  assert.equal((await ensureMarkdown(session)).state, 'conflict')
  transport.call = async () => { throw Error('offline') }
  assert.equal((await ensureMarkdown(session)).state, 'unavailable')
  assert.deepEqual(await readdir(home), [])
})
