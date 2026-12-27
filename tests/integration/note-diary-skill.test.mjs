import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { localDate } from '../../backend/src/note/automation-files.mjs'
import { diaryPrompt } from '../../backend/src/note/diary-prompt.mjs'
import { diaryIndex, diaryPlan } from '../../backend/src/note/skills/yy-agent-diary/scripts/diary.mjs'

const skill = new URL('../../backend/src/note/skills/yy-agent-diary/', import.meta.url)
const open = '<!-- YY:Agent日记 -->'
const close = '<!-- /YY:Agent日记 -->'
const first = '2026-12-18', yesterday = '2026-12-19', today = '2026-12-20'

// Simulate the files written by the Bot, without starting Note or reading Orca.
async function vault(t) {
  const base = await realpath(tmpdir())
  const data = await mkdtemp(join(base, 'yy-diary-test-'))
  t.after(async () => {
    assert.equal(dirname(await realpath(data)), base)
    await rm(data, { recursive: true, force: true })
  })
  const root = join(data, '个人笔记', 'Agent日记')
  await mkdir(root, { recursive: true })
  return {
    data, root,
    plan: (start = first, end = today) => diaryPlan(data, start, end),
    index: () => diaryIndex(data),
    read: name => readFile(join(root, name + '.md'), 'utf8'),
    put: (name, text) => writeFile(join(root, name + '.md'), text),
  }
}

function diary(date, status, title = '实验记录') {
  return [
    '---', 'title: "' + title + '"', 'type: "个人笔记"', 'date: "' + date + '"',
    'status: "' + status + '"', 'source: "Orca"', '---', '',
    open, '# ' + date + ' · ' + title, '', title + '。', close, '',
  ].join('\n')
}

function runPlan(data, { manual = false, recheck = false } = {}) {
  const script = fileURLToPath(new URL('scripts/diary.mjs', skill))
  const result = spawnSync(process.execPath, [
    script, ...(manual ? ['--today'] : []), 'plan', data, ...(recheck ? ['--recheck'] : []),
  ], {
    cwd: join(data, '个人笔记'), encoding: 'utf8', windowsHide: true, timeout: 10000,
    env: { ...process.env, YY_NOTE_DATA: data, YY_NOTE_ORCA_DISABLED: '1', YY_LOG_DIR: join(data, 'logs') },
  })
  assert.ifError(result.error)
  return result
}

test('日记从授权日逐日补缺，收尾和资料缺失的日期继续排队，已完成的日期保留人工补充', async t => {
  const v = await vault(t)
  await v.put(first, diary(first, '待收尾'))
  assert.deepEqual((await v.plan()).pending, [first, yesterday, today])
  assert.deepEqual((await v.plan(today)).pending, [today])

  const finalized = diary(first, '已记录') + '\n人工补充\n```yaml\nstatus: 待补全\n```\n'
  await v.put(first, finalized)
  assert.deepEqual(await v.plan(), { root: v.root, today, pending: [yesterday, today], protectedDates: [] })
  await v.put(yesterday, diary(yesterday, '待补全', '历史不完整，待补记').replaceAll('\n', '\r\n'))
  await v.put(today, diary(today, '待收尾', '科研代码方案与依赖缺失'))
  assert.deepEqual((await v.plan()).pending, [yesterday, today])
  await v.put(yesterday, diary(yesterday, '已记录', '无科研活动'))
  assert.deepEqual((await v.plan()).pending, [today])
  assert.deepEqual((await v.plan(first, '2026-12-21')).pending, [today, '2026-12-21'])
  await v.put(today, diary(today, '已记录', '科研代码方案与依赖缺失'))
  assert.deepEqual((await v.plan()).pending, [today])
  assert.deepEqual((await v.plan(first, '2026-12-21')).pending, ['2026-12-21'])
  assert.equal(await v.read(first), finalized)
})

test('日记按本地自然日跨越闰日，拒绝日期倒序和无效日历日', async t => {
  const v = await vault(t)
  assert.deepEqual((await v.plan('2024-02-28', '2024-03-01')).pending, ['2024-02-28', '2024-02-29', '2024-03-01'])
  await assert.rejects(v.plan(today, yesterday))
  await assert.rejects(v.plan('2026-02-29', today))
  await assert.rejects(v.plan(first, '2026-12-32'))
})

test('不同任务同日重跑识别技能模板，原位更新标题后仍链接原事件文件', async t => {
  const v = await vault(t)
  const instructions = await readFile(new URL('SKILL.md', skill), 'utf8')
  const template = instructions.match(/```markdown\r?\n([\s\S]*?)\r?\n```/)
  assert.ok(template)
  const name = today + ' · 复现分类基线'
  assert.equal((await v.plan(today)).existing, undefined)
  await v.put(name, template[1].replaceAll('YYYY-MM-DD', today).replaceAll('当日主要事件', '复现分类基线'))
  const next = await v.plan(today)
  assert.deepEqual(next.pending, [today])
  assert.deepEqual(next.existing, { [today]: name + '.md' })
  await v.put(next.existing[today].slice(0, -3), diary(today, '待收尾', '完成基线复核'))
  assert.deepEqual((await v.plan(today, '2026-12-21')).existing, next.existing)
  assert.deepEqual(await v.index(), { indexed: 1 })
  assert.ok((await v.read('index')).includes('[[个人笔记/Agent日记/' + name + '|' + today + ']] · 完成基线复核'))
})

test('同日多个事件文件或旧版日期文件与人工副本冲突时，保留全部原文并跳过该日', async t => {
  const v = await vault(t)
  const files = [
    [first, diary(first, '待收尾')],
    [yesterday, diary(yesterday, '待补全')],
    [yesterday + ' · 人工副本', '# 本人手写\n'],
    [today + ' · 开始训练', diary(today, '待收尾', '开始训练')],
    [today + ' · 评估模型', diary(today, '待收尾', '评估模型')],
  ]
  for (const [name, text] of files) await v.put(name, text)
  assert.deepEqual(await v.plan(), {
    root: v.root, today, pending: [first], protectedDates: [yesterday, today], existing: { [first]: first + '.md' },
  })
  assert.deepEqual(await v.index(), { indexed: 1 })
  const index = await v.read('index')
  assert.ok(index.includes('[[个人笔记/Agent日记/' + first + '|'))
  assert.doesNotMatch(index, /2026-12-(19|20)\s*(?:·|\|)/)
  for (const [name, text] of files) assert.equal(await v.read(name), text)
})

test('命令行未启用日记时拒绝定时和手动执行，已启用时 --today 只计划本地当天', async t => {
  const v = await vault(t)
  const config = join(v.data, '.yy-automations.json')
  await writeFile(join(v.data, 'AGENTS.md'), '# 本库指南')
  function plan(options) {
    const result = runPlan(v.data, options)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  assert.equal(runPlan(v.data).status, 1)
  assert.equal(runPlan(v.data, { manual: true }).status, 1)
  const day = localDate()
  const previous = new Date(day + 'T12:00:00Z')
  previous.setUTCDate(previous.getUTCDate() - 1)
  const start = previous.toISOString().slice(0, 10)
  const configure = (enabled, start) => writeFile(config, JSON.stringify({ schema: 'automations/1', enabled, start }))
  await configure(false, start)
  assert.equal(runPlan(v.data).status, 1)
  assert.equal(runPlan(v.data, { manual: true }).status, 1)
  await configure(true, '2026-02-29')
  assert.equal(runPlan(v.data).status, 1)
  await configure(true, start)
  // A run spanning midnight may include another day at the end.
  const scheduled = plan()
  assert.deepEqual(scheduled.pending, scheduled.today === day ? [start, day] : [start, day, scheduled.today])
  const manual = plan({ manual: true })
  assert.deepEqual(manual, { root: v.root, today: manual.today, pending: [manual.today], protectedDates: [] })
})

test('定时日记每轮从库根取最新指南，只在首次 plan 返回，复查与手动任务不重复传递', async t => {
  const v = await vault(t)
  const file = join(v.data, 'AGENTS.md')
  const config = join(v.data, '.yy-automations.json')
  const start = localDate()
  const state = JSON.stringify({ schema: 'automations/1', enabled: true, start })
  await writeFile(config, state)
  const prompt = diaryPrompt(v.data)
  for (const markdown of ['# 初始指南\n只记录完成的实验。', '# 新版规则\n补充“证据”与限制。']) {
    await writeFile(file, markdown)
    const result = runPlan(v.data)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    const { guide, ...plan } = JSON.parse(result.stdout)
    assert.ok(guide.includes(JSON.stringify({ file, markdown })))
    assert.deepEqual(plan, await v.plan(start, plan.today))
    assert.equal(diaryPrompt(v.data), prompt)
  }
  for (const mode of [{ recheck: true }, { manual: true }, { manual: true, recheck: true }]) {
    const result = runPlan(v.data, mode)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.ok(!Object.hasOwn(JSON.parse(result.stdout), 'guide'))
    assert.doesNotMatch(result.stdout, /新版规则|AGENTS\.md/)
  }
  assert.equal(await readFile(config, 'utf8'), state)
  assert.deepEqual((await readdir(v.data)).sort(), ['.yy-automations.json', 'AGENTS.md', '个人笔记'])
})

test('日记停用时不读取指南，启用后缺失、空白或链接指南时明确报错且不泄露正文和路径', async t => {
  const v = await vault(t)
  const file = join(v.data, 'AGENTS.md')
  const disabled = runPlan(v.data)
  assert.equal(disabled.status, 1)
  assert.doesNotMatch(disabled.stderr, /AGENTS\.md/)
  await writeFile(join(v.data, '.yy-automations.json'),
    JSON.stringify({ schema: 'automations/1', enabled: true, start: localDate() }))
  function unavailable(options) {
    const result = runPlan(v.data, options)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /无法读取.*AGENTS\.md/)
    assert.doesNotMatch(result.stderr, /私有内容|yy-diary-test-|diary\.mjs/)
  }
  unavailable()
  await writeFile(file, '  \n')
  unavailable({ recheck: true })
  await writeFile(file, '私有内容')
  await link(file, join(v.data, 'alias.md'))
  unavailable()
  unavailable({ manual: true })
  assert.deepEqual(await readdir(v.root), [])
})

test('同名手写笔记、非独立标记和损坏的自动区块均受保护且不进入日记索引', async t => {
  const v = await vault(t)
  const valid = diary(today, '待收尾')
  for (const text of [
    '# 本人手写\n',
    valid.slice(valid.indexOf(open)),
    valid.replace(open, '示例 ' + open),
    valid.replace(close, close + ' 示例'),
    valid.replace(open, ''),
    valid.replace(close, ''),
    valid.slice(0, valid.indexOf(open)) + close + '\n' + open + '\n',
    valid + open + '\n重复的自动区块\n' + close + '\n',
  ]) {
    await v.put(today, text)
    assert.deepEqual(await v.plan(today), { root: v.root, today, pending: [], protectedDates: [today] }, text)
    assert.deepEqual(await v.index(), { indexed: 0 })
    assert.equal(await v.read(today), text)
  }
})

test('索引按日期倒序链接实际日记，可重复生成，保留区外附注并拒绝覆盖人工索引或区内改动', async t => {
  const v = await vault(t)
  await v.put(first, diary(first, '已记录', '整理数据'))
  await v.put(today, diary(today, '待收尾', '缺少依赖').replaceAll('\n', '\r\n'))
  await v.put('2026-12-32', diary('2026-12-32', '已记录'))
  assert.deepEqual(await v.index(), { indexed: 2 })
  const original = await v.read('index')
  assert.deepEqual(original.split(/\r?\n/).filter(line => line.startsWith('- [[')), [
    '- [[个人笔记/Agent日记/2026-12-20|2026-12-20]] · 缺少依赖',
    '- [[个人笔记/Agent日记/2026-12-18|2026-12-18]] · 整理数据',
  ])
  await v.index()
  assert.equal(await v.read('index'), original)

  const note = '\r\n本人补充。\r\n'
  await v.put('index', original.replace(/\r?\n/g, '\r\n') + note)
  await v.put(yesterday, diary(yesterday, '已记录', '无科研活动'))
  assert.deepEqual(await v.index(), { indexed: 3 })
  const updated = await v.read('index')
  assert.ok(updated.endsWith(note))
  assert.match(updated, /缺少依赖[\s\S]+无科研活动[\s\S]+整理数据/)
  for (const manual of [updated.replace('整理数据', '人工调整'), '# 本人的索引\n']) {
    await v.put('index', manual)
    assert.deepEqual(await v.index(), { conflict: true })
    assert.equal(await v.read('index'), manual)
  }
})
