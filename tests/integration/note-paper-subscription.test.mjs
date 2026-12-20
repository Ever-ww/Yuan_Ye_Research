import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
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

async function inboxFixture(t) {
  const data = await mkdtemp(join(await realpath(tmpdir()), 'yy-paper-binding-'))
  await mkdir(join(data, '论文'))
  const events = workspaceEvents()
  const store = journal(data, 'read-inbox', { libraries: {} })
  const libraryId = 'f'.repeat(32)
  const papers = []
  const state = {
    botId: 'bot-A', listeners: 0, sent: [], updated: [], data, store, libraryId,
    upload(offset) {
      const seq = papers.length + 1
      const entry = { seq, paperId: String(seq).padStart(32, '0'), created: new Date(epoch + offset).toISOString() }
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
    get: async (_, seq) => ({ ...papers[seq - 1], name: seq + '.pdf', path: join(data, seq + '.pdf') }),
    update: async (_, seq, result) => { state.updated.push(seq); return result },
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
      thread.botId = state.botId
      state.before?.()
      await job.beforeSubmit()
      const path = JSON.parse(prompt.match(/^唯一输出：(.+)$/m)[1])
      const id = prompt.match(/read_id: "([a-f0-9]{32})"/)[1]
      state.sent.push([Number(id), thread.botId])
      await writeFile(path, id, { flag: 'wx' })
    },
    readNote: async (_, path) => ({ content: body, frontmatter: {
      type: '论文', read_id: await readFile(join(data, path), 'utf8'),
    } }),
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

test('订阅随小记建立和释放，忽略创建之前、关闭期间、上次启用未派发的论文', async t => {
  const f = await inboxFixture(t)
  f.upload(-1)
  f.subscription.enable(true, epoch)
  assert.equal(f.listeners, 0)
  f.upload(0)
  await f.enable(new Date(epoch).toISOString())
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
  f.paused = false
  f.upload(2)
  await f.enable(epoch + 3)
  f.upload(4)
  await f.settle()
  assert.deepEqual(f.sent, [[2, 'bot-A'], [5, 'bot-A']])
  assert.deepEqual(f.updated, [2, 5])
  await f.subscription.close()
  assert.equal(f.listeners, 0)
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

test('Read 的提交事件唤醒小记，真实 Note 索引和 Read 元数据同步，重启后不重复派发', {
  timeout: 90000,
  skip: !existsSync(python) ? '请先运行 npm run setup:read'
    : (!existsSync(join(root, '.venv-note', executable)) ||
      !existsSync(join(root, 'backend/src/note/frontend/vendor/MANIFEST.json'))) && '请先运行 npm run setup:note',
}, async t => {
  const pdf = execFileSync(python, ['-E', '-s', '-B', '-c',
    'import sys; from pypdf import PdfWriter; w=PdfWriter(); w.add_blank_page(612,792); ' +
    'w.add_metadata({"/Title":"Original PDF title"}); w.write(sys.stdout.buffer)'])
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
  async function api(url, init) {
    const result = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000), ...init })
    const json = await result.json()
    assert.ok(result.ok, JSON.stringify(json))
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
  let note = await control('note', 'start')
  await control('read', 'start')
  const seen = []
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
      await job.beforeSubmit()
      const target = JSON.parse(prompt.match(/^唯一输出：(.+)$/m)[1])
      const input = JSON.parse(prompt.match(/^输入：(.+)$/m)[1])
      const id = prompt.match(/read_id: "([a-f0-9]{32})"/)[1]
      seen.push({ id, target, input })
      assert.equal(vault, data)
      assert.equal(dirname(target), join(await realpath(data), '论文'))
      assert.equal(basename(input.path), id + '.pdf')
      assert.equal(input.pages, 1)
      assert.deepEqual(await readFile(input.path), pdf)
      assert.deepEqual(thread, {})
      await writeFile(target, '---\ntype: "论文"\nread_id: "' + id + '"\n' +
        'title: "小记建议的标题"\nauthor: "作者甲"\nyear: 2026\n---\n\n' + body, { flag: 'wx' })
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
  const path = '论文/' + basename(seen[0].target)
  assert.ok((await api(note + '/api/notes')).notes.some(entry => entry.path === path))
  for (const name of ['index.md', 'logs.md']) assert.ok((await readFile(join(data, name), 'utf8')).includes(path))
  const filled = await metadata(first.id)
  assert.equal(filled.title, 'Original PDF title')
  assert.equal(filled.author, '作者甲')
  assert.equal(filled.year, '2026')
  assert.equal(filled.abstract, summary)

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
  await subscription.retry()
  assert.equal(subscription.current().completed, 1)
  assert.equal(seen.length, 2)
})
