import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createReadService } from '../../backend/src/read-proxy.mjs'
import { watchPaperNotes } from '../../backend/src/note/paper-presence.mjs'
import { createWorkspaceMiddleware, workspaceEvents } from '../../backend/src/workspace.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const python = join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
const workspace = events => createWorkspaceMiddleware({ services: [createReadService(events)] })
const blankPdf = () => execFileSync(python, ['-E', '-s', '-B', '-c',
  'import sys; from pypdf import PdfWriter; w=PdfWriter(); w.add_blank_page(612,792); w.write(sys.stdout.buffer)'])

test('Read 在启动 Python 前校验来源、操作标记、方法和长度', async () => {
  const app = workspace()
  const host = '127.0.0.1:5173'
  const origin = 'http://' + host
  const valid = { origin, 'x-yy-action': '1', 'content-length': '2' }
  async function status(method, headers) {
    const response = { writeHead(code) { this.status = code; return this }, end() {} }
    await app({ url: '/api/read/items', method, headers: { host, ...headers } }, response)
    return response.status
  }
  assert.equal(await status('GET', { host: 'remote.invalid:5173' }), 403)
  assert.equal(await status('GET', { origin: 'http://127.0.0.1:6768' }), 403)
  assert.equal(await status('GET', { 'sec-fetch-site': 'cross-site' }), 403)
  assert.equal(await status('POST', { origin }), 403)
  assert.equal(await status('POST', { ...valid, origin: undefined }), 403)
  assert.equal(await status('PATCH', { ...valid, 'x-yy-action': '0' }), 403)
  assert.equal(await status('DELETE', valid), 405)
  assert.equal(await status('POST', { ...valid, 'content-length': undefined }), 411)
  assert.equal(await status('POST', { ...valid, 'content-length': '1000000' }), 413)
  await app.shutdown()
})

async function listen(events) {
  const app = workspace(events)
  const server = createServer((req, res) => app(req, res, () => res.writeHead(404).end()))
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  return {
    health: () => fetch(origin + '/api/yy/health'),
    read: (path, options) => fetch(origin + '/api/read/' + path, options),
    headers: { origin, 'x-yy-action': '1' },
    shutdown: app.shutdown,
    async close() {
      await app.shutdown()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

test('Read 并发请求只启动一个本机后台，支持 PDF 分段读取，退出重启保留原件', {
  skip: !existsSync(python) && '请先运行 npm run setup:read',
  timeout: 75000,
}, async () => {
  const pdf = blankPdf()
  const previous = process.env.YY_READ_DATA
  const previousPort = process.env.YY_READ_PORT
  const temp = resolve(tmpdir())
  const data = await mkdtemp(join(temp, 'yy-read-proxy-'))
  process.env.YY_READ_DATA = data
  process.env.YY_READ_PORT = '0'
  const children = []
  const started = ({ process }) => children.push(process)
  const spawns = channel('child_process')
  spawns.subscribe(started)
  let host
  try {
    host = await listen()
    assert.deepEqual(await (await host.health()).json(), { app: 'yy-research', version: 1 })
    assert.equal((await host.read('folders', { method: 'POST', body: '{}' })).status, 403)
    assert.equal(children.length, 0)
    const replies = await Promise.all(Array.from({ length: 4 }, () => host.read('items')))
    for (const reply of replies) {
      assert.equal(reply.status, 200)
      assert.equal(reply.headers.get('cross-origin-resource-policy'), 'same-origin')
      assert.equal(reply.headers.get('cache-control'), 'no-store')
      assert.equal(reply.headers.has('x-yy-read-token'), false)
      assert.deepEqual(await reply.json(), [])
    }
    assert.equal(children.length, 1)
    const created = await host.read('folders', {
      method: 'POST', headers: { ...host.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ name: '本机测试' }),
    })
    assert.equal(created.status, 201)
    const folder = await created.json()
    const form = new FormData()
    form.set('file', new Blob([pdf], { type: 'application/pdf' }), '测试论文.pdf')
    const upload = await host.read('files?parentId=' + folder.id, {
      method: 'POST', headers: host.headers, body: form,
    })
    assert.equal(upload.status, 201)
    const paper = await upload.json()
    assert.equal(paper.name, '测试论文.pdf')
    assert.equal(paper.parentId, folder.id)
    const path = 'items/' + paper.id
    const changed = await host.read(path, {
      method: 'PATCH', headers: { ...host.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ favorite: true }),
    })
    assert.equal((await changed.json()).favorite, true)
    const range = await host.read(path + '/pdf', { headers: { Range: 'bytes=0-3' } })
    assert.equal(range.status, 206)
    assert.equal(range.headers.get('content-range'), 'bytes 0-3/' + pdf.length)
    assert.equal(range.headers.get('accept-ranges'), 'bytes')
    assert.equal(await range.text(), '%PDF')
    await host.shutdown()
    assert.equal(children[0].exitCode, 0)
    assert.equal((await host.health()).status, 503)
    await host.close()

    host = await listen()
    const original = await host.read(path + '/pdf')
    assert.equal(original.headers.get('content-type'), 'application/pdf')
    assert.deepEqual(Buffer.from(await original.arrayBuffer()), pdf)
    assert.equal(children.length, 2)
    await host.shutdown()
    assert.equal(children[1].exitCode, 0)
  } finally {
    spawns.unsubscribe(started)
    await host?.close()
    if (previous === undefined) delete process.env.YY_READ_DATA
    else process.env.YY_READ_DATA = previous
    if (previousPort === undefined) delete process.env.YY_READ_PORT
    else process.env.YY_READ_PORT = previousPort
    assert.equal(dirname(data), temp)
    assert.match(basename(data), /^yy-read-proxy-[a-zA-Z0-9]+$/)
    await rm(data, { recursive: true })
  }
})

test('Read 仅在明确确认后为已整理的论文派发一次补充引用任务', {
  skip: !existsSync(python) && '请先运行 npm run setup:read',
  timeout: 75000,
}, async t => {
  const data = await mkdtemp(join(tmpdir(), 'yy-read-citations-'))
  const env = { YY_READ_DATA: data, YY_READ_PORT: '0', YY_READ_ORCA_DISABLED: '1' }
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const events = workspaceEvents()
  let host
  t.after(async () => {
    try { await host?.close() } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(data, { recursive: true, maxRetries: 3 })
    }
  })
  host = await listen(events)
  const form = new FormData()
  form.set('file', new Blob([blankPdf()], { type: 'application/pdf' }), '论文.pdf')
  const response = await host.read('files', { method: 'POST', headers: host.headers, body: form })
  assert.equal(response.status, 201)
  const { id: paperId } = await response.json()
  const path = 'items/' + paperId
  const provider = events.provider('read.paper.created')
  const { libraryId: book, latest } = await provider.list(0)
  await provider.update(book, latest, { paperId, abstract: '已有摘要' })
  async function submit(body, expected = 200, headers = host.headers) {
    const result = await host.read(path + '/summarize', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    assert.equal(result.status, expected)
    return result.json()
  }
  const explicit = { confirm: true, includeCitations: true }
  await submit(explicit, 409)
  events.provide('read.paper.subscriber', { since: null, botId: 'test-bot' })
  await submit(explicit, 403, { ...host.headers, origin: 'https://example.org' })
  for (const payload of [{ includeCitations: true }, { ...explicit, confirm: false },
    { ...explicit, botId: 'other' }, { ...explicit, citationCount: 3 },
    { ...explicit, includeCitations: 1 }, { ...explicit, includeCitations: null },
    { ...explicit, includeCitations: 'true' }]) await submit(payload, 422)
  assert.equal((await submit({ confirm: true })).noteState, 'done')
  assert.equal((await submit({ confirm: true, includeCitations: false })).noteState, 'done')
  assert.equal((await provider.list(0)).latest, latest)
  let wakeups = 0
  events.subscribe('read.paper.created', () => { wakeups++ })
  assert.equal((await submit(explicit)).noteState, 'waiting')
  assert.equal(wakeups, 1)
  assert.equal((await submit(explicit)).noteState, 'waiting')
  const queued = await provider.list(latest)
  assert.equal(queued.events.length, 1)
  const [{ seq, botId }] = queued.events
  assert.equal(seq, latest + 1)
  assert.equal(botId, 'test-bot')
  assert.equal((await provider.get(book, seq)).citationsOnly, true)
  await assert.rejects(provider.progress(book, latest, { paperId, state: 'done' }), { status: 404 })
  await provider.progress(book, seq, { paperId, state: 'running' })
  assert.equal((await submit(explicit)).noteState, 'running')
  await provider.update(book, seq, { paperId, citationCount: 108 })
  assert.deepEqual(await submit(explicit), { noteState: 'done', citationCount: 108 })
  assert.equal((await provider.list(0)).latest, seq)
  const items = await (await host.read('items')).json()
  assert.equal(items.find(item => item.id === paperId).citationCount, 108)
  const state = await (await host.read(path + '/metadata')).json()
  assert.equal(state.citationCount, 108)
  assert.equal(state.abstract, '已有摘要')
  assert.equal(state.noteState, 'done')
  assert.equal('botId' in state, false)
})

test('删除与恢复独立于小记订阅，同名重导入复用原笔记和缺项', {
  skip: !existsSync(python) && '请先运行 npm run setup:read', timeout: 75000,
}, async t => {
  const data = await mkdtemp(join(tmpdir(), 'yy-read-presence-'))
  const env = { YY_READ_DATA: join(data, 'Read'), YY_READ_PORT: '0', YY_READ_ORCA_DISABLED: '1' }
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]))
  const events = workspaceEvents()
  Object.assign(process.env, env)
  const host = await listen(events)
  let close
  t.after(async () => {
    close?.()
    try { await host.close() } finally {
      for (const [k, v] of previous) if (v === undefined) delete process.env[k]; else process.env[k] = v
      await rm(data, { recursive: true, maxRetries: 3 })
    }
  })
  const pdf = blankPdf()
  async function upload() {
    const form = new FormData()
    form.set('file', new Blob([pdf], { type: 'application/pdf' }), 'Example.pdf')
    const response = await host.read('files', { method: 'POST', headers: host.headers, body: form })
    assert.equal(response.status, 201)
    return response.json()
  }
  const { id } = await upload()
  const provider = events.provider('read.paper.created')
  const { libraryId, latest } = await provider.list(0)
  const name = 'Test · ' + id.slice(0, 12) + '.md'
  const vault = join(data, 'Note')
  for (const dir of ['论文', '引用']) await mkdir(join(vault, dir), { recursive: true })
  const a = join(vault, '论文', name), b = join(vault, '引用', name)
  const note = '---\nread_id: "' + id + '"\n---\n'
  await writeFile(a, note)
  await writeFile(b, note)
  await provider.update(libraryId, latest, { paperId: id, noteName: name, abstract: '小记中文摘要', citationCount: 9 })
  close = watchPaperNotes(events, vault)
  await events.provider('note.paper.presence')()
  const meta = async () => (await host.read('items/' + id + '/metadata')).json()
  async function check(expected) {
    const until = Date.now() + 6000
    let current
    do {
      current = await meta()
      if (current.noteMissing === expected) break
      await new Promise(resolve => setTimeout(resolve, 100))
    } while (Date.now() < until)
    assert.equal(current.noteMissing, expected)
    const [listed] = await (await host.read('items')).json()
    for (const key of ['noteState', 'noteMissing', 'noteAbstract', 'citationCount', 'abstract'])
      assert.equal(current[key], listed[key])
    return current
  }
  await rename(b, b + '.bak')
  assert.equal((await check('citations')).citationCount, null)
  await rename(a, a + '.bak')
  assert.equal((await check('both')).abstract, null)
  await rename(b + '.bak', b)
  assert.equal((await check('summary')).citationCount, 9)
  assert.ok((await (await host.read('auto-summary')).json()).noteRevision >= 3)
  assert.equal(events.provider('read.paper.subscriber'), undefined)
  const response = await host.read('items/' + id, {
    method: 'PATCH', headers: { ...host.headers, 'content-type': 'application/json' },
    body: JSON.stringify({ deleted: true }),
  })
  assert.equal(response.status, 200)
  const restored = await upload()
  assert.equal(restored.id, id)
  assert.equal(restored.noteMissing, 'summary')
  assert.equal(restored.citationCount, 9)
  close()
  await writeFile(a, note.replace(id, 'f'.repeat(32)))
  close = watchPaperNotes(events, vault)
  await events.provider('note.paper.presence')()
  assert.equal((await meta()).noteMissing, 'summary')
  await writeFile(a, note)
  const complete = await check(undefined)
  assert.equal(complete.abstract, '小记中文摘要')
  assert.equal(complete.citationCount, 9)
  assert.equal((await provider.list(0)).latest, latest)
})
