import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createNoteService } from '../../backend/src/note/service.mjs'
import { journal } from '../../backend/src/note/automation-files.mjs'
import { createPaperSubscription, paperMetadata } from '../../backend/src/note/paper-subscription.mjs'
import { createReadService } from '../../backend/src/read-proxy.mjs'
import { createWorkspaceMiddleware, workspaceEvents } from '../../backend/src/workspace.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const executable = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'
const python = join(root, '.venv', executable)
const summary = '比较两种方法的结果。\n只记录论文中的证据。'
const body = '<!-- YY:Read论文 -->\n\n## 摘要\n\n' + summary + '\n\n## 研究方法\n\n此处不属于摘要。'
const topic = 'read.paper.created'
const epoch = Date.UTC(2026, 11, 20)

const sourceLine = number => 'The model improved accuracy in experiment ' + number + '.'

function entry(number) {
  return '## ' + String(number).padStart(2, '0') + ' · 论点 ' + number +
    '\n\n定位：PDF 第 1 页，表 ' + number +
    '\n\n### 英文原文\n> ' + sourceLine(number) +
    '\n\n### 中文解读\n独立主张 ' + number + '\n\n### 适用范围\n仅限所测数据集。'
}

// Fake the native Agent's file writes, using only the paths and identity it
// actually receives. The integration test below uses Note's real YAML parser.
function outputFor(prompt, count = 3) {
  const target = JSON.parse(prompt.match(/^论文笔记：(.+)$/m)[1])
  const id = prompt.match(/read_id: "([a-f0-9]{32})"/)[1]
  const stem = basename(target, '.md')
  const supplement = prompt.includes('只补充引用。')
  const citationLink = '[[引用/' + stem + '|查看全部引用]]'
  if (!supplement) assert.ok(prompt.includes(citationLink), '论文笔记应使用带目录的引用链接')
  const main = { file: target, frontmatter: { type: '论文', read_id: id, title: '小记建议的标题', author: '作者甲', year: 2026 },
    content: body + '\n\n## 可引用证据\n' + citationLink }
  if (prompt.includes('只补充摘要。')) {
    assert.equal(supplement, false)
    assert.match(prompt, /已有引用笔记只作为链接目标，不读取、不修改、不重建/)
    assert.doesNotMatch(prompt, /^引用笔记：|先写引用笔记|^### 英文原文/m)
    return { id, main, supplement }
  }
  const file = JSON.parse(prompt.match(/^引用笔记：(.+)$/m)[1])
  assert.equal(basename(file), basename(target))
  assert.equal(dirname(file), join(dirname(dirname(target)), '引用'))
  assert.doesNotMatch(prompt, /^首条引用路径：/m)
  assert.match(prompt, /不设数量上限/)
  assert.match(prompt, /^### 英文原文\n> 逐字摘录/m)
  assert.match(prompt, /^### 中文解读/m)
  assert.match(prompt, /禁止改写、翻译、回译/)
  const returnLink = '[[论文/' + stem + '|返回论文摘要]]'
  assert.ok(prompt.includes(returnLink), '引用笔记应使用带目录的摘要链接')
  const citation = {
    file, frontmatter: { type: '引用', read_id: id, title: '原论文引用', source: '原论文', status: '待核实' },
    content: ['<!-- YY:Read引用 -->', returnLink, ...Array.from({ length: count }, (_, i) => entry(i + 1))].join('\n\n'),
  }
  return { id, main, citation, supplement }
}

async function writeOutput({ main, citation, supplement }, serialize = JSON.stringify) {
  for (const note of [citation, !supplement && main].filter(Boolean)) {
    await writeFile(note.file, serialize(note), { flag: 'wx' })
  }
}

async function inboxFixture(t) {
  const data = await mkdtemp(join(await realpath(tmpdir()), 'yy-paper-binding-'))
  await mkdir(join(data, '论文'))
  await mkdir(join(data, '引用'))
  await writeFile(join(data, 'AGENTS.md'), '# 论文专用指南\n标注原文位置')
  const events = workspaceEvents()
  const store = journal(data, 'read-inbox', { libraries: {} })
  const libraryId = 'f'.repeat(32)
  const papers = []
  const state = {
    botId: 'bot-A', listeners: 0, sent: [], updated: [], progress: [], outputs: [], results: [], data, store, libraryId,
    subscriber: () => events.provider('read.paper.subscriber'),
    upload(offset, fields) {
      const seq = papers.length + 1
      const entry = { seq, paperId: String(seq).padStart(32, '0'), created: new Date(epoch + offset).toISOString(), ...fields }
      papers.push(entry)
      events.publish(topic)
      return entry
    },
  }
  const subscribe = events.subscribe
  events.subscribe = (name, callback) => {
    state.listeners++
    const stop = subscribe(name, callback)
    return () => { state.listeners--; stop() }
  }
  events.provide(topic, {
    list: async after => ({ libraryId, latest: papers.length, events: papers.slice(after) }),
    get: async (_, seq) => {
      if (state.trashed) throw Object.assign(Error('missing-paper'), { status: 404 })
      return { ...papers[seq - 1], name: seq + '.pdf', pages: 1, path: join(data, seq + '.pdf') }
    },
    verifyQuotes: async (book, seq, { paperId, quotes }) => {
      assert.equal(book, libraryId)
      assert.equal(paperId, papers[seq - 1].paperId)
      assert.ok(quotes.length)
      return state.match ?? { verified: true }
    },
    update: async (_, seq, result) => { state.updated.push(seq); state.results.push(result); return result },
    progress: async (book, seq, status) => {
      state.progress.push({ book, seq, ...status })
      if (state.failProgress) throw Error('progress')
    },
  })
  const subscription = createPaperSubscription({
    events, data, getPort: () => 0,
    getTransport: async () => {
      if (state.offline) throw Error('connection')
      return { call: async () => ({
        botsEnabled: true, bots: state.botId
          ? [{ id: state.botId, name: '小记', hostId: 'local', paused: state.paused }] : [],
      }) }
    },
    async turn(_, __, thread, prompt, job) {
      state.onTurn?.(prompt)
      thread.botId = state.botId
      await state.before?.()
      await job.beforeSubmit()
      const output = outputFor(prompt, state.count)
      state.outputs.push(output)
      state.sent.push([Number(output.id), thread.botId])
      if (state.lostAck) throw Error('transport')
      state.modify?.(output)
      await writeOutput(output)
    },
    readNote: async (_, path) => JSON.parse(await readFile(join(data, path), 'utf8')),
  })
  t.after(async () => {
    await subscription.close()
    await rm(data, { recursive: true, force: true, maxRetries: 2 })
  })
  const settle = () => t.waitFor(() => assert.equal(subscription.busy(), false), { timeout: 3000 })
  const enable = async (since = epoch, botId = state.botId) => {
    subscription.enable(true, since, botId)
    await settle()
  }
  return Object.assign(state, { subscription, settle, enable })
}

test('小记准备会话期间论文移入回收站则停发，恢复后可确认重试', async t => {
  const f = await inboxFixture(t)
  f.before = () => { f.trashed = true }
  await f.enable()
  f.upload(1)
  await f.settle()
  assert.deepEqual(f.sent, [])
  f.trashed = false
  f.before = undefined
  await f.subscription.retry()
  assert.equal(f.sent.length, 1)
})

test('小记派发前加载当前库的完整指南，缺失时不发送，修复后按新内容重试', async t => {
  const f = await inboxFixture(t)
  const file = join(f.data, 'AGENTS.md')
  const prompts = []
  f.onTurn = prompt => prompts.push(prompt)
  await f.enable()
  f.upload(1)
  await f.settle()
  assert.ok(prompts[0].includes(JSON.stringify({ file, markdown: await readFile(file, 'utf8') })))
  await rm(file)
  f.upload(2)
  await f.settle()
  assert.match(f.subscription.current().hint, /AGENTS\.md/)
  assert.equal(prompts.length, 1)
  assert.doesNotMatch(JSON.stringify(await f.store.read()), /论文专用指南|标注原文位置/)
  await writeFile(file, '更新后的证据规则')
  await f.subscription.retry()
  assert.equal(prompts.length, 2)
  assert.match(prompts[1], /更新后的证据规则/)
  assert.doesNotMatch(prompts[1], /论文专用指南/)
  assert.deepEqual(f.updated, [1, 2])
})

test('订阅随小记建立和释放，忽略创建之前、关闭期间、上次启用未派发的论文', async t => {
  const f = await inboxFixture(t)
  f.upload(-1)
  f.subscription.enable(true, epoch)
  assert.equal(f.listeners, 0)
  assert.equal(f.subscriber(), undefined)
  f.upload(0)
  await f.enable(new Date(epoch).toISOString())
  assert.deepEqual(f.subscriber(), { since: epoch, botId: 'bot-A' })
  assert.deepEqual(f.sent, [[2, 'bot-A']])
  await f.enable()
  assert.equal(f.listeners, 1)
  f.paused = true
  const queued = f.upload(1)
  await f.settle()
  assert.equal(f.subscription.current().state, 'waiting')
  const [waiting] = (await f.store.read()).libraries[f.libraryId].waiting
  assert.equal(waiting.created, queued.created)
  assert.equal(waiting.botId, 'bot-A')
  f.subscription.enable(false)
  assert.equal(f.listeners, 0)
  assert.equal(f.subscriber(), undefined)
  f.paused = false
  f.upload(2)
  await f.enable(epoch + 3)
  f.upload(4)
  await f.settle()
  assert.deepEqual(f.sent, [[2, 'bot-A'], [5, 'bot-A']])
  assert.deepEqual(f.updated, [2, 5])
  await f.subscription.close()
  assert.equal(f.listeners, 0)
  assert.equal(f.subscriber(), undefined)
})

test('旧论文按手动提交时间和指定小记消费，自动与手动任务都向 Read 回报进度', async t => {
  const f = await inboxFixture(t)
  const { paperId } = f.upload(-2)
  await f.enable()
  f.upload(-1, { manual: true, botId: 'bot-A' })
  f.upload(1, { manual: true, botId: 'bot-B' })
  f.upload(2, { manual: true })
  const manual = f.upload(3, { manual: true, botId: 'bot-A', paperId })
  const auto = f.upload(4)
  await f.settle()
  assert.deepEqual(f.sent, [[1, 'bot-A'], [6, 'bot-A']])
  assert.deepEqual(f.updated, [manual.seq, auto.seq])
  assert.equal(f.progress.length, 6)
  for (const { seq, paperId } of [manual, auto]) {
    assert.deepEqual(f.progress.filter(row => row.seq === seq),
      ['waiting', 'running', 'done'].map(state => ({ book: f.libraryId, seq, paperId, state })))
  }
})

test('手动任务暂停后等待原小记，重新启用或替换小记均不接手过期任务', async t => {
  const f = await inboxFixture(t)
  await f.enable()
  f.offline = true
  f.upload(1, { manual: true, botId: 'bot-A' })
  await f.settle()
  assert.equal(f.progress.at(-1).state, 'waiting')
  f.subscription.enable(false)
  f.offline = false
  await f.enable(epoch + 2)
  f.before = () => { f.botId = 'bot-B' }
  f.upload(3, { manual: true, botId: 'bot-A' })
  await f.settle()
  await f.enable(epoch + 2)
  assert.deepEqual(f.subscriber(), { since: epoch + 2, botId: 'bot-B' })
  assert.deepEqual(f.sent, [])
  assert.deepEqual((await f.store.read()).libraries[f.libraryId].waiting, [])
})

test('手动任务丢失回执标为待核对，重试只读回文件，进度上报失败也不重复派发', async t => {
  const f = await inboxFixture(t)
  await f.enable()
  f.lostAck = true
  const { paperId } = f.upload(1, { manual: true, botId: 'bot-A' })
  await f.settle()
  assert.deepEqual(f.progress.map(row => row.state), ['waiting', 'running', 'blocked'])
  await f.subscription.retry()
  assert.equal(f.subscription.current().state, 'blocked')
  const [waiting] = (await f.store.read()).libraries[f.libraryId].waiting
  assert.equal(waiting.dispatched, true)
  // Re-enabling the same Bot advances the subscription window. A task already
  // sent must still be reconcilable without dispatching it a second time.
  f.subscription.enable(false)
  await f.enable(epoch + 2)
  assert.equal(f.subscription.current().state, 'blocked')
  assert.equal(f.outputs[0].main.file, join(f.data, '论文', waiting.name))
  assert.equal(f.outputs[0].id, paperId)
  await writeOutput(f.outputs[0])
  f.lostAck = false
  f.failProgress = true
  await f.subscription.retry()
  assert.equal(f.progress.at(-1).state, 'done')
  f.upload(2, { manual: true, botId: 'bot-A' })
  await f.settle()
  await f.subscription.retry()
  assert.equal(f.subscription.current().state, 'idle')
  assert.deepEqual(f.sent, [[1, 'bot-A'], [2, 'bot-A']])
  assert.deepEqual(f.updated, [1, 2])
})

test('旧版未记录日期的等待项回查 Read，只有订阅后且未派发的任务可补收', async t => {
  const f = await inboxFixture(t)
  const waiting = [-2, -1, 0, 1].map((offset, i) => {
    const { seq, paperId } = f.upload(offset)
    return { seq, paperId, failed: true, ...(i === 3 && { dispatched: true }) }
  })
  await f.store.write({ libraries: { [f.libraryId]: { cursor: 4, waiting } } })
  await f.enable()
  await f.subscription.retry()
  assert.deepEqual(f.sent, [[3, 'bot-A']])
  assert.equal(f.subscription.current().state, 'blocked')
  assert.deepEqual((await f.store.read()).libraries[f.libraryId].waiting.map(row => row.seq), [4])
})

test('连接中断或临时暂停后仅恢复同一小记的未派发任务，准备发送时也核对小记身份', async t => {
  const f = await inboxFixture(t)
  await f.enable()
  f.offline = true
  f.upload(1)
  await f.settle()
  assert.equal(f.subscription.current().state, 'waiting')
  f.offline = false
  await f.enable()
  assert.deepEqual(f.sent, [[1, 'bot-A']])
  f.before = () => { f.botId = 'bot-B' }
  f.upload(2)
  await f.settle()
  assert.equal(f.subscription.current().state, 'waiting')
  assert.deepEqual(f.sent, [[1, 'bot-A']])
  f.before = undefined
  await f.enable()
  assert.deepEqual(f.sent, [[1, 'bot-A']])
  f.upload(3)
  await f.settle()
  assert.deepEqual(f.sent, [[1, 'bot-A'], [3, 'bot-B']])
  f.before = () => f.subscription.enable(false)
  f.upload(4)
  await f.settle()
  assert.equal(f.listeners, 0)
  assert.deepEqual(f.sent, [[1, 'bot-A'], [3, 'bot-B']])
})

test('回填只取已标记且属于这篇论文的摘要，拒绝空摘要、错配和手写笔记', () => {
  const id = 'b'.repeat(32)
  const frontmatter = { type: '论文', read_id: id, year: '未说明' }
  assert.deepEqual(paperMetadata({ content: body.replaceAll('\n', '\r\n'), frontmatter }, id),
    { paperId: id, abstract: summary })
  assert.throws(() => paperMetadata({ content: body, frontmatter }, 'a'.repeat(32)))
  assert.throws(() => paperMetadata({ content: body.replace(summary, ''), frontmatter }, id))
  assert.throws(() => paperMetadata({ content: '## 摘要\n手写记录', frontmatter }, id))
})

test('同名论文优先用 Read 题名和各自的 ID，缺少题名时用 PDF 文件名，每篇各有一份摘要和引用', async t => {
  const f = await inboxFixture(t)
  const title = '两种方法的对比'
  for (const digit of ['1', '2']) f.upload(1, { title, paperId: digit.repeat(32) })
  const third = f.upload(2, { title: '  ' })
  await f.enable()
  assert.deepEqual(f.updated, [1, 2, 3])
  const names = ['1', '2'].map(digit => title + ' · ' + digit.repeat(12) + '.md')
  names.push('3 · ' + third.paperId.slice(0, 12) + '.md')
  for (const folder of ['论文', '引用']) assert.deepEqual((await readdir(join(f.data, folder))).sort(), names.toSorted())
  for (const [index, { main, citation }] of f.outputs.entries()) {
    assert.equal(basename(main.file), names[index])
    assert.equal(basename(citation.file), names[index])
    assert.equal(f.results[index].noteName, names[index])
    assert.equal(citation.frontmatter.read_id, main.frontmatter.read_id)
  }
})

test('手动补引用按 Read ID 匹配旧笔记，不覆盖已改写的内容、不回写摘要，重放完成事件也不派单', async t => {
  const f = await inboxFixture(t)
  const { paperId } = f.upload(1, { manual: true, botId: 'bot-A', citationsOnly: true, title: 'Read 新题名' })
  const old = join(f.data, '论文', '未改名前的题名 · ' + paperId.slice(0, 12) + '.md')
  const saved = JSON.stringify({ frontmatter: { type: '论文', read_id: paperId },
    content: '<!-- YY:Read论文 -->\n\n## 我自己的摘要\n手写补充。' })
  await writeFile(old, saved, { flag: 'wx' })
  await f.enable()
  assert.equal(f.outputs[0].supplement, true)
  assert.equal(f.outputs[0].main.file, old)
  assert.equal(await readFile(old, 'utf8'), saved)
  assert.deepEqual(await readdir(join(f.data, '引用')), [basename(old)])
  assert.deepEqual(f.results, [{ paperId, citationCount: 3, noteName: basename(old) }])
  f.upload(2, { completed: true })
  await f.settle()
  assert.deepEqual(f.sent, [[1, 'bot-A']])
  assert.deepEqual(f.updated, [1])
})

async function summaryRepair(f, fields = {}) {
  const paperId = '1'.repeat(32)
  const name = '原题名 · ' + paperId.slice(0, 12) + '.md'
  f.upload(1, { manual: true, botId: f.botId, paperId, summaryOnly: true, title: '新题名',
    citationCount: 17, noteName: name, ...fields })
  const file = join(f.data, '引用', name)
  const evidence = { frontmatter: { type: '引用', read_id: paperId, title: '原题名 · 证据', source: '原题名', status: '已核实' },
    content: '<!-- YY:Read引用 -->\n[[论文/' + basename(name, '.md') + ']]\n## 01 · 论点\n### 可引用表述\n手工核实的资料。' }
  const original = JSON.stringify(evidence)
  await writeFile(file, original, { flag: 'wx' })
  // A summary repair must not impose today's quote format on old notes.
  f.match = { verified: false, reason: 'mismatch' }
  return { paperId, name, file, original, evidence, target: join(f.data, '论文', name) }
}

test('仅补摘要沿用原名和核对数量，保留旧格式引用及人工校订，丢失回执后只核对文件', async t => {
  const f = await inboxFixture(t)
  const { file, original, name, target, paperId } = await summaryRepair(f)
  f.lostAck = true
  await f.enable()
  assert.equal(f.outputs[0].main.file, target)
  assert.equal(f.outputs[0].citation, undefined)
  await f.subscription.retry()
  assert.deepEqual(f.updated, [])
  const { main } = f.outputs[0]
  await writeFile(target, JSON.stringify({ ...main, content: body }), { flag: 'wx' })
  await f.subscription.retry()
  assert.deepEqual(f.updated, [])
  await writeFile(target, JSON.stringify(main))
  await f.subscription.retry()
  assert.equal(f.sent.length, 1)
  assert.deepEqual(f.results, [{ paperId, noteName: name, citationCount: 17, abstract: summary,
    title: '小记建议的标题', author: '作者甲', year: '2026' }])
  assert.equal(await readFile(file, 'utf8'), original)
})

test('未指定原名时按 Read ID 找到唯一引用，摘要和引用均缺失时按原名重建两份', async t => {
  const f = await inboxFixture(t)
  const { name, file, original } = await summaryRepair(f, { noteName: undefined })
  await f.enable()
  assert.equal(await readFile(file, 'utf8'), original)
  assert.deepEqual(await readdir(join(f.data, '论文')), [name])
  assert.equal(f.results[0].noteName, name)
  assert.equal(f.results[0].citationCount, 17)
  f.match = undefined
  const paperId = '2'.repeat(32)
  const noteName = '旧题名 · ' + paperId.slice(0, 12) + '.md'
  f.upload(2, { manual: true, botId: f.botId, paperId, title: '新题名', noteName })
  await f.settle()
  assert.deepEqual(f.updated, [1, 2])
  assert.equal(f.results[1].noteName, noteName)
  assert.equal(f.results[1].citationCount, 3)
  for (const folder of ['论文', '引用']) assert.deepEqual((await readdir(join(f.data, folder))).sort(), [name, noteName].sort())
})

test('只补摘要前核对引用归属、标记、书目信息和原名，无法唯一确定时拒绝派单', async t => {
  const f = await inboxFixture(t)
  const { file, original, name } = await summaryRepair(f)
  const duplicate = join(f.data, '引用', '另一份' + name)
  await writeFile(duplicate, original, { flag: 'wx' })
  await f.enable()
  assert.equal(f.sent.length, 0)
  await rm(duplicate)
  for (const invalid of [
    original.replace('1'.repeat(32), 'a'.repeat(32)),
    original.replace('YY:Read引用', '其他'),
    original.replace('"source":"原题名"', '"source":""'),
  ]) {
    await writeFile(file, invalid)
    await f.subscription.retry()
    assert.deepEqual(f.updated, [])
    assert.equal(f.sent.length, 0)
    assert.equal(await readFile(file, 'utf8'), invalid)
  }
  await writeFile(file, original)
  await f.subscription.retry()
  assert.deepEqual(f.updated, [1])
})

test('派单前摘要已恢复或原引用已删除时停止，不覆盖用户文件、不扩大补写范围', async t => {
  const f = await inboxFixture(t)
  const { file, target, original } = await summaryRepair(f)
  f.before = () => writeFile(target, '手写资料', { flag: 'wx' })
  await f.enable()
  assert.equal(await readFile(target, 'utf8'), '手写资料')
  assert.equal(await readFile(file, 'utf8'), original)
  assert.equal(f.sent.length, 0)
  await rm(target)
  f.before = () => rm(file)
  await f.subscription.retry()
  await f.subscription.retry()
  assert.deepEqual(await readdir(join(f.data, '论文')), [])
  assert.deepEqual(await readdir(join(f.data, '引用')), [])
  assert.deepEqual(f.updated, [])
  assert.equal(f.sent.length, 0)
})

test('按实际证据数量跨越两位编号，保留无关文件，发现大编号断档时不重复派发', async t => {
  const f = await inboxFixture(t)
  f.count = 108
  const { paperId } = f.upload(1)
  const unrelated = join(f.data, '引用', '其他论文 · 123456789abc.md')
  await writeFile(unrelated, '手写内容', { flag: 'wx' })
  let complete
  f.modify = ({ citation }) => {
    complete = structuredClone(citation)
    citation.content = citation.content.replace(entry(100), '')
  }
  await f.enable()
  assert.equal(f.subscription.current().state, 'blocked')
  assert.deepEqual(f.updated, [])
  const { main, citation } = f.outputs[0]
  assert.match(citation.content, /^## 99 · 论点 99$/m)
  assert.doesNotMatch(citation.content, /^## 100 ·/m)
  assert.match(citation.content, /^## 101 · 论点 101$/m)
  assert.match(complete.content, /^## 108 · 论点 108$/m)
  await writeFile(citation.file, JSON.stringify(complete))
  const phantom = main.content + '\n[[引用/未落盘-' + basename(main.file, '.md') + '|错误引用]]'
  await writeFile(main.file, JSON.stringify({ ...main, content: phantom }))
  await f.subscription.retry()
  assert.equal(f.subscription.current().state, 'blocked')
  assert.deepEqual(f.updated, [])
  await writeFile(main.file, JSON.stringify(main))
  await f.subscription.retry()
  assert.equal(f.subscription.current().state, 'idle')
  assert.deepEqual(f.sent, [[1, 'bot-A']])
  assert.equal(f.results[0].paperId, paperId)
  assert.equal(f.results[0].citationCount, 108)
  assert.deepEqual((await readdir(join(f.data, '引用'))).sort(), [basename(unrelated), basename(main.file)].sort())
  assert.equal(await readFile(unrelated, 'utf8'), '手写内容')
})

test('输出仅有论文摘要不算已完成，后续导入不重发，手动重试只补缺少的引用', async t => {
  const f = await inboxFixture(t)
  f.modify = output => { output.citation = undefined; output.main.content = body }
  f.upload(1)
  await f.enable()
  const main = f.outputs[0].main.file
  const before = await readFile(main, 'utf8')
  assert.equal(f.subscription.current().state, 'blocked')
  assert.match(f.subscription.current().hint, /未生成引用.*费用/)
  assert.deepEqual(f.updated, [])
  f.modify = undefined
  f.upload(2)
  await f.settle()
  assert.deepEqual(f.updated, [2])
  await f.subscription.retry()
  assert.equal(f.outputs[2].supplement, true)
  assert.equal(await readFile(main, 'utf8'), before)
  assert.equal(f.results.at(-1).abstract, summary)
  assert.equal(f.results.at(-1).citationCount, 3)
  assert.equal(f.subscription.current().state, 'idle')
  assert.deepEqual(f.sent.map(([id]) => id), [1, 2, 1])
})

test('不接受缺页、错配、重复、空小节或断链的引用，修复后重试只校验文件', async t => {
  const f = await inboxFixture(t)
  const corrupt = [
    ({ citation }) => { citation.content = citation.content.replace('PDF 第 1 页，表 2', 'PDF 第 2 页，表 2') },
    ({ citation }) => { citation.frontmatter.read_id = 'a'.repeat(32) },
    ({ citation }) => { citation.content = citation.content.replace('独立主张 2', '独立主张 1') },
    ({ citation }) => { citation.content = citation.content.replace(sourceLine(2), sourceLine(1)) },
    ({ citation }) => { citation.content = citation.content.replace(sourceLine(1), '根据表格转述了实验结果。') },
    ({ citation }) => { citation.content = citation.content.replace(sourceLine(1), 'The model 提高准确率。') },
    ({ citation }) => { citation.content = citation.content.replace('> The model', 'The model') },
    ({ citation }) => { citation.content = citation.content.replace('### 英文原文', '### 可引用表述') },
    ({ citation }) => { citation.content = citation.content.replace('仅限所测数据集。', '') },
    ({ citation }) => { citation.content = citation.content.replace('[[论文/', '[[其他/') },
    ({ citation }) => { citation.content = citation.content.replace(entry(2), '') },
    ({ main }) => { main.content = body },
    ({ citation }) => { citation.content = citation.content.replace('<!-- YY:Read引用 -->', '') },
    ({ citation }) => { citation.content = citation.content.replace('定位：PDF 第 1 页，表 2', '') },
    ({ citation }) => { citation.content = citation.content.replace('## 02 ·', '## 01 ·') },
    ({ citation }) => { citation.frontmatter.status = '已核实' },
    ({ main }) => { main.content = main.content.replace('[[引用/', '[[') },
    ({ citation }) => { citation.content = citation.content.replace('[[论文/', '[[') },
    ({ main }) => { main.content += '\n' + main.content.split('\n').at(-1) },
    ({ citation }) => { citation.content = citation.content.split('\n## 01 ·')[0] },
  ]
  const originals = []
  f.modify = output => {
    originals.push(structuredClone(output))
    corrupt[Number(output.id) - 1](output)
  }
  for (const i of corrupt.keys()) f.upload(i)
  await f.enable()
  assert.equal(f.subscription.current().state, 'blocked')
  assert.deepEqual(f.updated, [])
  assert.equal(f.sent.length, corrupt.length)
  for (const { main, citation } of originals) {
    for (const note of [main, citation]) await writeFile(note.file, JSON.stringify(note))
  }
  await f.subscription.retry()
  assert.equal(f.sent.length, corrupt.length)
  assert.equal(f.subscription.current().state, 'idle')
  assert.deepEqual(f.updated, corrupt.map((_, i) => i + 1))
})

test('英文引文与 PDF 不符或文字层不可读时不回填，重新核对文件不重复调用模型', async t => {
  const f = await inboxFixture(t)
  f.match = { verified:false, page:1, reason:'mismatch' }
  f.upload(1)
  await f.enable()
  assert.equal(f.subscription.current().state, 'blocked')
  assert.match(f.subscription.current().hint, /PDF 第 1 页.*未匹配到连续的英文原文/)
  assert.doesNotMatch(JSON.stringify(await f.store.read()), /improved accuracy|独立主张/)
  f.match = { verified:false, page:1, reason:'unreadable' }
  await f.subscription.retry()
  assert.match(f.subscription.current().hint, /无法提取标注页的文字/)
  assert.deepEqual(f.updated, [])
  f.match = { verified:true }
  await f.subscription.retry()
  assert.deepEqual(f.updated, [1])
  assert.equal(f.results[0].citationCount, 3)
  assert.deepEqual(f.sent, [[1,'bot-A']])
})

test('只提炼出一条可靠证据也可完成。遇到无关的同名笔记停止且不调用模型', async t => {
  const f = await inboxFixture(t)
  f.count = 1
  f.upload(1)
  const { paperId } = f.upload(2)
  const file = join(f.data, '论文', '2 · ' + paperId.slice(0, 12) + '.md')
  const third = f.upload(3)
  const citationFile = join(f.data, '引用', '3 · ' + third.paperId.slice(0, 12) + '.md')
  const custom = JSON.stringify({ content: '手写笔记' })
  await writeFile(file, custom, { flag: 'wx' })
  await writeFile(citationFile, custom, { flag: 'wx' })
  await f.enable()
  assert.equal(f.results[0].citationCount, 1)
  assert.deepEqual(f.updated, [1])
  assert.equal(f.subscription.current().state, 'blocked')
  assert.equal(await readFile(file, 'utf8'), custom)
  assert.equal(await readFile(citationFile, 'utf8'), custom)
  assert.deepEqual(f.sent, [[1, 'bot-A']])
})

test('Read 的提交事件唤醒小记，真实 Note 索引和 Read 元数据同步，重启后不重复派发', {
  timeout: 90000,
  skip: !existsSync(python) ? '请先运行 npm run setup:read'
    : (!existsSync(join(root, '.venv-note', executable)) ||
      !existsSync(join(root, 'backend/src/note/frontend/vendor/MANIFEST.json'))) && '请先运行 npm run setup:note',
}, async t => {
  const pdf = execFileSync(python, ['-E', '-s', '-B', '-c', `
import sys, json, io
from pypdf import PdfWriter
from pypdf.generic import NameObject, DictionaryObject, DecodedStreamObject
w = PdfWriter()
page = w.add_blank_page(612, 792)
font = DictionaryObject({NameObject('/Type'):NameObject('/Font'), NameObject('/Subtype'):NameObject('/Type1'),
                         NameObject('/BaseFont'):NameObject('/Helvetica')})
page['/Resources'][NameObject('/Font')] = DictionaryObject({NameObject('/F1'):font})
stream = DecodedStreamObject()
stream.set_data(b'\\n'.join(f'BT /F1 6 Tf 30 {775 - 7*i} Td ({line}) Tj ET'.encode()
                            for i, line in enumerate(json.load(sys.stdin))))
page[NameObject('/Contents')] = stream
w.add_metadata({'/Title':'Original PDF title'})
buffer = io.BytesIO()
w.write(buffer)
sys.stdout.buffer.write(buffer.getvalue())
`], {input:JSON.stringify(Array.from({length:108}, (_, i) => sourceLine(i + 1)))})
  const temp = await mkdtemp(join(tmpdir(), 'yy-paper-subscription-'))
  const data = join(temp, 'Note')
  const env = { YY_NOTE_DATA: data, YY_NOTE_PORT: '0', YY_READ_DATA: join(temp, 'Read'), YY_READ_PORT: '0' }
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  // The production event bus and Python workers are isolated to this test.
  // The only subscriber here has an injected transport; no real Bot is opened.
  const events = workspaceEvents()
  const app = createWorkspaceMiddleware({ services: [createNoteService(), createReadService(events)] })
  const server = createServer((req, res) => app(req, res, () => res.writeHead(404).end()))
  let subscription
  t.after(async () => {
    try {
      await subscription?.close()
      await app.shutdown()
    } finally {
      if (server.listening) await new Promise(resolve => {
        server.close(resolve)
        server.closeAllConnections()
      })
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(temp, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const headers = { origin, 'x-yy-action': '1' }
  async function api(url, init, expected) {
    const result = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000), ...init })
    const json = await result.json()
    if (expected === undefined) assert.ok(result.ok, JSON.stringify(json))
    else assert.equal(result.status, expected, JSON.stringify(json))
    return json
  }
  async function control(service, action) {
    const result = await api(origin + '/api/yy/services/' + service, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ action }),
    })
    assert.equal(result.state, 'running')
    return 'http://' + result.address
  }
  async function upload(name) {
    const form = new FormData()
    form.set('file', new Blob([pdf], { type: 'application/pdf' }), name)
    return api(origin + '/api/read/files', { method: 'POST', headers, body: form })
  }
  const metadata = id => api(origin + '/api/read/items/' + id + '/metadata')
  const summarize = (id, expected = 200, body = { confirm: true }, source = origin) =>
    api(origin + '/api/read/items/' + id + '/summarize', {
      method: 'POST', headers: { ...headers, origin: source, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, expected)
  const trash = (id, deleted) => api(origin + '/api/read/items/' + id, {
    method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ deleted }),
  })
  let note = await control('note', 'start')
  await control('read', 'start')
  const seen = []
  let pause
  const subscribe = () => createPaperSubscription({
    events, data,
    getPort: () => Number(new URL(note).port),
    getTransport: () => ({
      async call(method) {
        assert.equal(method, 'bots.list')
        return { botsEnabled: true, bots: [{ id: 'test', name: '小记', hostId: 'local' }] }
      },
    }),
    async turn(_transport, vault, thread, prompt, job) {
      assert.match(prompt, /YY 科研笔记编写指南/)
      assert.match(prompt, /小记的论文引用/)
      await job.beforeSubmit()
      const output = outputFor(prompt, prompt.includes('只补充引用。') ? 15 : seen.length ? 3 : 108)
      const { id, main: { file: target }, citation } = output
      const input = JSON.parse(prompt.match(/^输入：(.+)$/m)[1])
      if (input.name === 'altered.pdf') {
        citation.content = citation.content.replace(sourceLine(2), sourceLine(999))
      }
      seen.push({ id, target, input, citation })
      await pause?.promise
      assert.equal(vault, data)
      assert.equal(dirname(target), join(await realpath(data), '论文'))
      assert.equal(basename(input.path), id + '.pdf')
      assert.equal(input.pages, 1)
      assert.deepEqual(await readFile(input.path), pdf)
      assert.deepEqual(thread, {})
      if (citation) assert.equal(dirname(citation.file), join(await realpath(data), '引用'))
      await writeOutput(output, ({ frontmatter, content }) => '---\n' +
        Object.entries(frontmatter).map(([k, v]) => k + ': ' + JSON.stringify(v)).join('\n') + '\n---\n\n' + content)
      return '这段回复不能作为摘要。'
    },
  })
  const settled = () => t.waitFor(() => assert.equal(subscription.busy(), false), { timeout: 15000 })
  subscription = subscribe()
  subscription.enable(true, undefined, 'test')
  await settled()
  assert.equal(subscription.current().state, 'idle')
  // Preload the native index before the external edit. No manual refresh or
  // retry is allowed between this upload and the first successful backfill.
  await api(note + '/api/notes')
  const first = await upload('论文测试.pdf')
  await t.waitFor(() => assert.ok(seen.length || subscription.current().state === 'blocked'), { timeout: 15000 })
  await settled()
  assert.equal(subscription.current().state, 'idle', subscription.current().hint)
  assert.equal(subscription.current().completed, 1)
  assert.equal(subscription.current().revision, 1)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].id, first.id)
  assert.equal(seen[0].input.name, first.name)
  const name = 'Original PDF title · ' + first.id.slice(0, 12) + '.md'
  assert.equal(basename(seen[0].target), name)
  const path = '论文/' + name
  const citationPath = '引用/' + name
  const indexed = (await api(note + '/api/notes')).notes.map(entry => entry.path)
  const files = [path, citationPath]
  assert.deepEqual(indexed.filter(file => /^(论文|引用)\//.test(file)).sort(), files.toSorted())
  for (const folder of ['论文', '引用']) assert.deepEqual(await readdir(join(data, folder)), [name])
  const contents = await readFile(join(data, citationPath), 'utf8')
  assert.equal(contents.match(/^type: "引用"$/gm).length, 1)
  assert.equal(contents.match(/^## \d+ · /gm).length, 108)
  assert.equal(contents.match(/^### 英文原文\n> The model improved accuracy in experiment \d+\.$/gm).length, 108)
  assert.equal(contents.match(/^定位：PDF 第 1 页，表 \d+$/gm).length, 108)
  assert.equal(contents.match(/\[\[论文\//g).length, 1)
  assert.equal((await readFile(join(data, path), 'utf8')).match(/\[\[引用\//g).length, 1)
  const backlinks = async file => (await api(note + '/api/notes/' + encodeURIComponent(file)))
    .backlinks.map(link => link.path).sort()
  assert.deepEqual(await backlinks(path), ['index.md', citationPath])
  assert.deepEqual(await backlinks(citationPath), ['index.md', path])
  for (const name of ['index.md', 'logs.md']) {
    const text = await readFile(join(data, name), 'utf8')
    for (const file of files) assert.ok(text.includes(file), name + ' ' + file)
  }
  const filled = await metadata(first.id)
  assert.equal(filled.title, 'Original PDF title')
  assert.equal(filled.author, '作者甲')
  assert.equal(filled.year, '2026')
  assert.equal(filled.abstract, summary)
  assert.equal(filled.noteState, 'done')
  assert.equal(filled.citationCount, 108)

  // The pending event survives both services and the subscriber restarting.
  await subscription.close()
  const second = await upload('离线时导入.pdf')
  assert.equal((await metadata(second.id)).abstract, null)
  note = await control('note', 'restart')
  await control('read', 'restart')
  subscription = subscribe()
  subscription.enable(true, undefined, 'test')
  await settled()
  assert.equal(subscription.current().state, 'idle', subscription.current().hint)
  assert.equal(subscription.current().completed, 1)
  assert.deepEqual(seen.map(call => call.id), [first.id, second.id])
  assert.deepEqual(await metadata(first.id), filled)
  assert.equal((await metadata(second.id)).abstract, summary)
  const secondName = 'Original PDF title · ' + second.id.slice(0, 12) + '.md'
  assert.deepEqual(await backlinks('论文/' + secondName), ['index.md', '引用/' + secondName])
  assert.deepEqual(await backlinks('引用/' + secondName), ['index.md', '论文/' + secondName])
  assert.deepEqual(await backlinks(path), ['index.md', citationPath])
  assert.deepEqual(await backlinks(citationPath), ['index.md', path])
  await subscription.retry()
  assert.equal(subscription.current().completed, 1)
  assert.equal(seen.length, 2)

  // This PDF predates the new subscription. Only an explicit request may
  // enqueue it. Hold the native turn open while Read checks its progress.
  await subscription.close()
  const old = await upload('历史论文.pdf')
  const availability = () => api(origin + '/api/read/paper-subscription')
  assert.deepEqual(await availability(), { available:false })
  await summarize(old.id, 409)
  const since = Date.now() + 1
  await t.waitFor(() => assert.ok(Date.now() >= since))
  subscription = subscribe()
  subscription.enable(true, since, 'test')
  await settled()
  assert.deepEqual(await availability(), { available:true })
  assert.equal(seen.length, 2)
  assert.equal((await metadata(old.id)).abstract, null)
  await summarize(old.id, 422, { confirm: false })
  await summarize(old.id, 422, { confirm: true, botId: 'other' })
  await summarize(old.id, 403, { confirm: true }, 'https://example.org')
  pause = Promise.withResolvers()
  try {
    assert.equal((await summarize(old.id)).noteState, 'waiting')
    await t.waitFor(() => assert.equal(seen.length, 3), { timeout: 15000 })
    assert.equal((await metadata(old.id)).noteState, 'running')
    assert.equal((await summarize(old.id)).noteState, 'running')
    await trash(old.id, true)
  } finally {
    pause.resolve()
  }
  await settled()
  assert.equal(subscription.current().state, 'blocked')
  await trash(old.id, false)
  assert.equal((await metadata(old.id)).noteState, 'blocked')
  assert.equal((await summarize(old.id)).noteState, 'blocked')
  // A blocked task must neither delay the next upload nor retry itself.
  const next = await upload('后续论文.pdf')
  await t.waitFor(() => assert.equal(seen.length, 4), { timeout: 15000 })
  await settled()
  assert.equal((await metadata(next.id)).noteState, 'done')
  assert.equal((await metadata(old.id)).abstract, null)
  await subscription.retry()
  const completed = await metadata(old.id)
  assert.equal(completed.noteState, 'done')
  assert.equal(completed.abstract, summary)
  assert.equal(completed.title, 'Original PDF title')
  await subscription.retry()
  assert.deepEqual(seen.map(call => call.id), [first.id, second.id, old.id, next.id])

  // Backfill only after explicit consent, one paper at a time. Keep the first
  // turn open so disabling the setting races a real, in-flight task.
  await subscription.close()
  const backlog = [await upload('早期论文一.pdf'), await upload('早期论文二.pdf')]
  const restored = await upload('历史回收站.pdf')
  await trash(restored.id, true)
  const auto = (enabled, expected = 200, extra = {}) =>
    api(origin + '/api/read/auto-summary', enabled === undefined ? undefined : {
      method: 'POST', headers: { ...headers, 'content-type':'application/json' },
      body: JSON.stringify({enabled, confirm:true, ...(enabled && {includeCitations:true}), ...extra}),
    }, expected)
  assert.equal((await auto()).enabled, false)
  await auto(true, 409)
  const boundary = Date.now() + 1
  await t.waitFor(() => assert.ok(Date.now() >= boundary))
  subscription = subscribe()
  subscription.enable(true, boundary, 'test')
  await settled()
  await auto(true, 422, {confirm:false})
  await auto(true, 422, {botId:'other'})
  await auto(true, 422, {includeCitations:undefined})
  await auto(true, 422, {includeCitations:false})
  assert.equal(seen.length, 4)
  pause = Promise.withResolvers()
  try {
    assert.deepEqual(await auto(true), {enabled:true})
    await t.waitFor(() => assert.equal(seen.length, 5), {timeout:15000})
    const state = await auto()
    assert.equal(state.activePaper, backlog[0].id)
    assert.equal(state.enabled, true)
    assert.equal('botId' in state, false)
    await auto(false)
  } finally { pause.resolve() }
  await settled()
  assert.equal((await metadata(backlog[0].id)).noteState, 'done')
  assert.equal((await metadata(backlog[1].id)).noteState, null)
  assert.equal(seen.length, 5)
  await auto(true)
  await settled()
  assert.equal((await metadata(backlog[1].id)).noteState, 'done')
  assert.equal((await metadata(backlog[1].id)).abstract, summary)
  await subscription.close()
  subscription = subscribe()
  subscription.enable(true, boundary, 'test')
  await settled()
  assert.equal((await auto()).enabled, true)
  assert.deepEqual(seen.slice(4).map(item => item.id), backlog.map(item => item.id))
  await trash(restored.id, false)
  await t.waitFor(() => assert.equal(seen.at(-1).id, restored.id), {timeout:15000})
  await settled()
  assert.equal((await metadata(restored.id)).noteState, 'done')
  await subscription.close()
  await auto(false)
  assert.equal((await auto()).enabled, false)

  // Existing summary from a pre-citation installation. The original Note
  // has a hand edit and no outward links. The new citation note must appear among
  // its backlinks without changing any of its bytes.
  const prior = await upload('已整理.pdf')
  const provider = events.provider(topic)
  const { libraryId, latest } = await provider.list(0)
  const priorPath = '论文/原题名 · ' + prior.id.slice(0, 12) + '.md'
  const previousNote = '---\ntype: "论文"\nread_id: "' + prior.id + '"\n---\n\n' + body + '\n\n手写段落。'
  await writeFile(join(data, priorPath), previousNote, { flag: 'wx' })
  await provider.update(libraryId, latest, { paperId: prior.id, abstract: '先前的小记摘要' })
  const before = await metadata(prior.id)
  const calls = seen.length
  subscription = subscribe()
  subscription.enable(true, undefined, 'test')
  await settled()
  assert.equal(seen.length, calls)
  // An enabled subscription has already consumed this import. Enabling
  // backfill alone must find it, with no second turn on a concurrent manual click.
  pause = Promise.withResolvers()
  try {
    await auto(true)
    await t.waitFor(() => assert.equal(seen.length, calls + 1), { timeout: 15000 })
    assert.equal((await auto()).activePaper, prior.id)
    assert.equal((await summarize(prior.id, 200, { confirm: true, includeCitations: true })).noteState, 'running')
    await auto(true)
  } finally { pause.resolve() }
  await settled()
  assert.equal(subscription.current().state, 'idle', subscription.current().hint)
  assert.equal(await readFile(join(data, priorPath), 'utf8'), previousNote)
  assert.deepEqual(await metadata(prior.id), { ...before, citationCount: 15 })
  const priorCitation = '引用/' + basename(priorPath)
  assert.equal(basename(seen.at(-1).citation.file), basename(priorPath))
  assert.deepEqual(await backlinks(priorPath), ['index.md', priorCitation])
  assert.deepEqual(await backlinks(priorCitation), ['index.md'])
  const filenames = seen.map(call => basename(call.target)).sort()
  for (const folder of ['论文', '引用']) assert.deepEqual((await readdir(join(data, folder))).sort(), filenames)
  assert.equal((await summarize(prior.id, 200, { confirm: true, includeCitations: true })).citationCount, 15)
  await auto(false)
  await auto(true)
  await settled()
  assert.equal(seen.length, calls + 1)

  const altered = await upload('altered.pdf')
  await t.waitFor(() => assert.equal(seen.at(-1).id, altered.id), { timeout:15000 })
  await settled()
  assert.equal(subscription.current().state, 'blocked')
  assert.match(subscription.current().hint, /PDF 第 1 页.*未匹配到连续的英文原文/)
  assert.equal((await metadata(altered.id)).citationCount, null)
  const edited = seen.at(-1).citation.file
  const invalid = await readFile(edited, 'utf8')
  assert.ok(invalid.includes(sourceLine(999)))
  await writeFile(edited, invalid.replace(sourceLine(999), sourceLine(2)))
  await subscription.retry()
  assert.equal(subscription.current().state, 'idle', subscription.current().hint)
  assert.equal((await metadata(altered.id)).citationCount, 3)
  assert.equal(seen.filter(({id}) => id === altered.id).length, 1)

  // Mirror the presence scanner for the isolated workers. Even with automatic
  // backfill enabled, deletion alone never consents to another paid turn.
  const removeNotes = async (missing, expectedCalls) => {
    const row = (await provider.listLinks()).papers.find(item => item.paperId === first.id)
    assert.equal(row.noteName, name)
    const summary = missing === 'citations', citation = missing === 'summary'
    if (!summary) await rm(join(data, path))
    if (!citation) await rm(join(data, citationPath))
    await provider.syncLinks(libraryId, [{ ...row, summary, citation }])
    await auto(true)
    await settled()
    assert.equal((await metadata(first.id)).noteMissing, missing)
    assert.equal(seen.filter(({ id }) => id === first.id).length, expectedCalls)
  }
  const repair = async (payload, count, calls) => {
    assert.equal((await summarize(first.id, 200, { confirm: true, ...payload })).noteState, 'waiting')
    await settled()
    assert.equal(subscription.current().state, 'idle', subscription.current().hint)
    const result = await metadata(first.id)
    assert.equal(result.noteMissing, undefined)
    assert.equal(result.abstract, summary)
    assert.equal(result.citationCount, count)
    assert.equal(seen.filter(({ id }) => id === first.id).length, calls)
    assert.deepEqual(await backlinks(path), ['index.md', citationPath])
    assert.deepEqual(await backlinks(citationPath), ['index.md', path])
  }
  await removeNotes('summary', 1)
  await summarize(first.id, 409)
  await repair({ summaryOnly: true }, 108, 2)
  assert.equal(await readFile(join(data, citationPath), 'utf8'), contents)
  const repaired = await readFile(join(data, path), 'utf8')
  await removeNotes('citations', 2)
  await repair({ includeCitations: true }, 15, 3)
  assert.equal(await readFile(join(data, path), 'utf8'), repaired)
  await removeNotes('both', 3)
  await repair({}, 3, 4)
})
