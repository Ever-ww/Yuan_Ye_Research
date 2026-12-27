import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createNoteAgent } from '../../backend/src/note/agent.mjs'
import { notePrompt } from '../../backend/src/note/agent-prompt.mjs'
import { createNoteAutomations } from '../../backend/src/note/automations.mjs'
import { journal, localDate } from '../../backend/src/note/automation-files.mjs'
import { diaryIndex } from '../../backend/src/note/skills/yy-agent-diary/scripts/diary.mjs'
import { createPaperSubscription } from '../../backend/src/note/paper-subscription.mjs'
import { workspaceEvents } from '../../backend/src/workspace.mjs'

async function fixture(t) {
  const data = await mkdtemp(join(await realpath(tmpdir()), 'yy-auto-test-'))
  t.after(() => rm(data, { recursive: true, force: true }))
  await mkdir(join(data, '个人笔记', 'Agent日记'), { recursive: true })
  await mkdir(join(data, '论文'))
  await mkdir(join(data, '引用'))
  await writeFile(join(data, 'AGENTS.md'), '# 当日规则\n保留实验编号')
  await diaryIndex(data)
  const state = { state: 'ready', enabled: false, scheduled: false, time: '22:00' }
  const calls = []
  const bot = { id: 'bot-test', hostId: 'local', name: '小记', folder: 'note', createdAt: Date.now() - 60000 }
  const runtime = { botsEnabled: true, bots: [bot] }
  const getTransport = async () => ({ call: async method => {
    assert.equal(method, 'bots.list')
    if (runtime.offline) throw Error('offline')
    return runtime
  } })
  let loaded = false
  const binding = async (_, action) => {
    if (action) calls.push(action)
    if (action === 'install' && runtime.conflict) return { state: 'conflict', hint: '人工技能冲突' }
    const before = loaded
    if (action) loaded = action === 'install'
    return { state: loaded ? 'connected' : 'disconnected', changed: loaded !== before }
  }
  const cron = {
    busy: () => false,
    status: async () => { calls.push('read'); return { ...state } },
    configure: async input => {
      calls.push('save')
      Object.assign(state, input, { scheduled: true })
      return { ...state }
    },
    runNow: async () => { calls.push('run'); return { ...state, triggered: true } },
  }
  const start = async (options = {}) => {
    const automation = await createNoteAutomations({ data, cron, binding, getTransport, ...options })
    t.after(() => automation.close())
    return automation
  }
  return { data, state, calls, start, settings: journal(data, 'automations', {}), bot, runtime }
}

test('首次配置只读，日记仅允许显式开启，跨域、附带任意路径及缺少确认均拒绝', async t => {
  const { data, calls, start, settings, state } = await fixture(t)
  const session = await start()
  const api = createNoteAgent({ data, getAutomation: () => session })
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const origin = 'http://127.0.0.1:' + server.address().port
  const url = origin + '/api/note/agent/automation'
  function post(body, source = origin) {
    return fetch(url, { method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-yy-action': '1', origin: source } })
  }
  const initial = await (await fetch(url)).json()
  assert.equal(initial.initialized, false)
  assert.equal(initial.papers, true)
  assert.equal(initial.diary.enabled, false)
  assert.equal(initial.diary.time, '22:00')
  assert.equal((await fetch(url + '/activity')).status, 200)
  assert.deepEqual(calls, ['read'])
  const save = { action: 'save', confirm: true, papers: false, enabled: true, time: '21:03' }
  assert.equal((await post(save, 'https://example.org')).status, 403)
  for (const body of [{ ...save, path: '/file' }, { ...save, time: '00:60' }, { ...save, confirm: false },
    { action: 'run', confirm: true }, { action: 'retry', confirm: true, id: 'hijack' }]) {
    assert.equal((await post(body)).status, 400)
  }
  assert.deepEqual(calls, ['read'])
  const saved = await (await post(save)).json()
  assert.equal(saved.initialized, true)
  assert.equal(saved.diary.time, save.time)
  assert.equal(saved.papers, false)
  assert.equal((await settings.read()).start, localDate())
  assert.equal((await (await post({ action: 'run', confirm: true })).json()).diary.triggered, true)
  state.state = 'conflict'
  const result = await (await post({ ...save, papers: true, enabled: false })).json()
  assert.equal(result.diary.state, 'conflict')
  assert.equal(result.papers, true)
  assert.equal((await settings.read()).enabled, true)
  assert.equal(calls.filter(item => item === 'save').length, 1)
  assert.doesNotMatch(await readFile(join(data, '.yy-automations.json'), 'utf8'), /prompt|chat|token/i)
})

test('启用后离线补记复用原生日程，跳过已完成、执行中及停用的计划', async t => {
  const { calls, settings, state, start } = await fixture(t)
  const yesterday = new Date()
  yesterday.setDate(yesterday.getDate() - 1)
  const config = { enabled: true, initialized: true, papers: false, start: localDate(yesterday), time: '23:59' }
  await settings.write(config)
  Object.assign(state, { enabled: true, scheduled: true, lastRunAt: Date.now(), lastRunStatus: 'skipped_missed' })
  const session = await start()
  await t.waitFor(() => assert.ok(calls.includes('run')), { timeout: 3000 })
  await session.status()
  await session.status()
  await session.close()
  state.lastRunStatus = 'completed'
  await (await start()).status()
  state.lastRunAt = +yesterday
  state.running = true
  await (await start()).status()
  state.running = false
  await settings.write({ ...config, enabled: false })
  await (await start()).status()
  assert.equal(calls.filter(item => item === 'run').length, 1)
})

test('日记技能只在已开启且原生计划有效时加载，手动命令与定时任务同时停用', async t => {
  const { data, start, calls, state } = await fixture(t)
  const session = await start()
  const prompt = instruction => notePrompt({ action: 'chat', data, instruction, checkDiary: session.diaryActive })
  const save = enabled => session.change({ action: 'save', confirm: true, enabled, time: '22:00', papers: true })
  await assert.rejects(prompt('/日记'), /开启每日总结/)
  await assert.rejects(prompt('/yy-agent-diary'), /开启每日总结/)
  assert.deepEqual(calls, [])
  for (const text of ['怎么生成日记？', '不要写日记', '解释 yy-agent-diary', '什么叫 /日记']) {
    assert.doesNotMatch(await prompt(text), /YY:NOTE:DIARY|--today/)
  }
  assert.equal((await save(true)).diary.loaded, true)
  const manual = await prompt('/日记')
  assert.match(manual, /^\[YY:NOTE:DIARY:v1\]/)
  assert.match(manual, /SKILL.md/)
  assert.match(manual, /--today/)
  assert.match(manual, /保留实验编号/)
  await writeFile(join(data, 'AGENTS.md'), '# 修改后的日记规则')
  const updated = await prompt('/yy-agent-diary')
  assert.match(updated, /修改后的日记规则/)
  assert.doesNotMatch(updated, /保留实验编号/)
  state.enabled = false
  await assert.rejects(prompt('/日记'), /开启每日总结/)
  state.enabled = true
  await save(false)
  await assert.rejects(prompt('/日记'), /开启每日总结/)
  assert.equal((await save(true)).diary.loaded, true)
  assert.deepEqual(calls.filter(call => call !== 'read'), ['install', 'save', 'save', 'remove', 'install', 'save'])
})

test('派发时丢失回执，重试和后续导入都不能让同篇论文重复发送', async t => {
  const { data } = await fixture(t)
  const events = workspaceEvents()
  const topic = 'read.paper.created'
  const papers = [{ seq: 1, paperId: 'a'.repeat(32) }]
  events.provide(topic, {
    list: async after => ({ libraryId: 'c'.repeat(32), latest: papers.length, events: papers.slice(after) }),
    get: async (_, seq) => ({ ...papers[seq - 1], path: join(data, 'test.pdf'), name: 'test.pdf' }),
  })
  let sent = 0
  const open = () => createPaperSubscription({
    events, data,
    getTransport: async () => ({ call: async () => ({
      botsEnabled: true, bots: [{ id: 'test', name: '小记', hostId: 'local' }],
    }) }),
    turn: async (_, __, ___, prompt, job) => {
      await job.beforeSubmit()
      sent++
      throw Error('transport')
    },
  })
  const sub = open()
  sub.enable(true, undefined, 'test')
  await t.waitFor(() => assert.equal(sub.busy(), false))
  assert.equal(sub.current().state, 'blocked')
  assert.equal(sent, 1)
  papers.push({ seq: 2, paperId: 'b'.repeat(32) })
  events.publish(topic)
  await t.waitFor(() => assert.equal(sub.busy(), false))
  assert.equal(sent, 2)
  await sub.retry()
  await sub.close()
  const second = open()
  second.enable(true, undefined, 'test')
  await second.retry()
  await second.close()
  assert.equal(sent, 2)
})

test('订阅从小记实际创建时间生效，离线可恢复，删除或手动关闭立即停止', async t => {
  const { start, runtime, bot, calls } = await fixture(t)
  runtime.bots = []
  let active
  const paper = {
    enable(value, from, id) { active = value ? { from, id } : null },
    current: () => ({ state: 'idle', completed: 0, revision: 0 }),
    busy: () => false, close: async () => {},
  }
  const session = await start({ paper, events: workspaceEvents() })
  const save = papers => session.change({ action: 'save', confirm: true, enabled: false, time: '22:00', papers })
  assert.equal((await session.status()).papers, false)
  assert.equal((await save(true)).bot, 'missing')
  assert.equal(active, null)
  assert.deepEqual(calls, [])
  runtime.bots = [bot]
  session.refreshBot()
  await t.waitFor(() => assert.deepEqual(active, { from: bot.createdAt, id: bot.id }))
  runtime.offline = true
  assert.equal((await session.status()).bot, 'unavailable')
  assert.equal(active, null)
  runtime.offline = false
  await session.status()
  assert.deepEqual(active, { from: bot.createdAt, id: bot.id })
  runtime.bots = []
  assert.equal((await session.status()).bot, 'missing')
  assert.equal(active, null)
  runtime.bots = [{ ...bot, id: 'new', createdAt: Date.now() - 500 }]
  await session.status()
  assert.equal(active.id, 'new')
  await save(false)
  assert.equal(active, null)
  await session.status()
  assert.equal(active, null)
  const renew = Date.now()
  await save(true)
  assert.ok(active.from >= renew)
})

test('日记入口同名冲突时不创建计划，论文订阅仍可单独保存', async t => {
  const { start, runtime, calls, settings } = await fixture(t)
  const session = await start()
  runtime.conflict = true
  const result = await session.change({ action: 'save', confirm: true, enabled: true, time: '21:00', papers: false })
  assert.equal(result.papers, false)
  assert.equal(result.diary.enabled, false)
  assert.match(result.hint, /冲突/)
  assert.equal(calls.includes('save'), false)
  assert.equal((await settings.read()).enabled, false)
})
