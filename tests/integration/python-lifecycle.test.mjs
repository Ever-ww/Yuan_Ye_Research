import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createPythonService } from '../../backend/src/python-proxy.mjs'
import { createReadService } from '../../backend/src/read-proxy.mjs'
import { createWorkspaceMiddleware } from '../../backend/src/workspace.mjs'
import { createWriteService } from '../../backend/src/write-proxy.mjs'
import { createNoteService } from '../../backend/src/note/service.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const python = join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
const listen = server => new Promise((resolve, reject) =>
  server.once('error', reject).listen(0, '127.0.0.1', () => resolve(server.address().port)))
const close = server => new Promise(resolve => server.close(resolve))

async function workspace(services) {
  const app = createWorkspaceMiddleware({ services })
  const server = createServer((req, res) => app(req, res, () => res.writeHead(404).end()))
  const origin = 'http://127.0.0.1:' + await listen(server)
  const headers = { origin, 'x-yy-action': '1', 'content-type': 'application/json' }
  const url = name => origin + '/api/yy/services/' + name
  return {
    origin, url, headers, shutdown: app.shutdown,
    async control(name, action, expected = 200, fields = {}) {
      const response = await fetch(url(name), action && {
        method: 'POST', headers, body: JSON.stringify({ action, ...fields }),
      })
      const body = await response.json()
      assert.equal(response.status, expected, JSON.stringify(body))
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.ok(Object.keys(body).every(key => ['state', 'busy', 'live', 'address', 'detail'].includes(key)))
      if (body.state === 'running') assert.match(body.address, /^127\.0\.0\.1:[1-9]\d{0,4}$/)
      else assert.equal(Object.hasOwn(body, 'address'), false)
      return body
    },
    async close() {
      await app.shutdown()
      await close(server)
    },
  }
}

test('服务状态查询不启动 Python，控制接口拒绝跨源、缺少确认标记和任意参数', async () => {
  let launches = 0
  const host = await workspace([createPythonService('read', () => 1024, () => { launches++ })])
  try {
    assert.deepEqual(await host.control('read'), { state: 'idle', busy: false, live: false })
    assert.equal((await fetch(host.url('unknown'))).status, 404)
    const url = host.url('read')
    const send = async (patch = {}, body = { action: 'start' }, method = 'POST') => {
      const response = await fetch(url, { method, headers: { ...host.headers, ...patch }, body: JSON.stringify(body) })
      return response.status
    }
    assert.equal((await fetch(url, { headers: { origin: 'http://localhost:9999' } })).status, 403)
    assert.equal(await send({ origin: 'http://localhost:9999' }), 403)
    assert.equal(await send({ 'x-yy-action': '0' }), 403)
    assert.equal(await send({ 'content-type': 'text/plain' }), 415)
    assert.equal(await send({}, { action: 'run' }), 400)
    assert.equal(await send({}, { action: 'stop', confirmLive: 'false' }), 400)
    assert.equal(await send({}, { action: 'stop', pid: 42 }), 400)
    assert.equal(await send({}, { action: 'stop', extra: 'x'.repeat(256) }), 413)
    assert.equal(await send({}, { action: 'start' }, 'PATCH'), 405)
    assert.equal(await send({}, { action: 'stop' }, 'DELETE'), 405)
    assert.equal((await host.control('read', 'stop')).state, 'stopped')
    assert.equal((await fetch(host.origin + '/api/read/items')).status, 503)
    assert.equal(launches, 0)
  } finally {
    await host.close()
  }
})

test('Note 独立页面、同源笔记保存、重启持久化与端口隔离', {
  skip: !existsSync(join(root, 'backend/src/note/frontend/vendor/MANIFEST.json')) && '请先运行 npm run setup:note',
  timeout: 45000,
}, async t => {
  const data = await mkdtemp(join(tmpdir(), 'yy-note-'))
  let accesses = 0
  const other = createServer((_req, res) => { accesses++; res.end('other') })
  const port = await listen(other)
  const previous = { YY_NOTE_PORT: process.env.YY_NOTE_PORT, YY_NOTE_DATA: process.env.YY_NOTE_DATA }
  process.env.YY_NOTE_PORT = String(port)
  process.env.YY_NOTE_DATA = data
  const host = await workspace([createNoteService()])
  t.after(async () => {
    await host.close()
    if (other.listening) await close(other)
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(data, { recursive: true, force: true })
  })
  const control = (...args) => host.control('note', ...args)
  const assistant = host.origin + '/api/note/agent'
  assert.equal((await fetch(host.origin + '/api/note/notes')).status, 404)
  assert.equal((await fetch(assistant)).status, 503)
  assert.equal((await control()).state, 'idle')
  assert.match((await control('start', 503)).detail, /Note.*已被占用/)
  assert.equal(accesses, 0)
  await close(other)
  const origin = 'http://127.0.0.1:' + port
  assert.equal('http://' + (await control('start')).address, origin)
  assert.equal((await control()).state, 'running')
  assert.deepEqual(await (await fetch(assistant)).json(), { messages: [], busy: false })
  assert.equal((await fetch(assistant, { headers: { origin } })).status, 403)
  assert.equal((await fetch(assistant + '/send', {
    method: 'POST', headers: { origin: host.origin, 'x-yy-action': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'summarize', path: '../other.md', instruction: 'x' }),
  })).status, 400)
  assert.equal((await fetch(assistant + '/new', {
    method: 'POST', headers: { origin: host.origin, 'x-yy-action': '1', 'content-type': 'application/json' },
    body: '{}',
  })).status, 200)
  const page = await fetch(origin)
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors .*127\.0\.0\.1:5173/)
  assert.match(await page.text(), /static\/bridge\.js/)
  assert.match(await (await fetch(origin + '/static/bridge.js')).text(), /yy:note:can-stop/)
  assert.equal((await fetch(origin + '/_yy/service')).status, 403)
  assert.equal((await (await fetch(origin + '/health')).json()).app, 'NoteDiscovery')
  const url = origin + '/api/notes/' + encodeURIComponent('验证笔记.md')
  const content = '# 科研记录\n\n[[图谱]]'
  const save = from => fetch(url, {
    method: 'POST', headers: { origin: from, 'content-type': 'application/json' },
    body: JSON.stringify({ content }),
  })
  assert.equal((await save(host.origin)).status, 403)
  assert.equal((await save('https://example.org')).status, 403)
  assert.equal((await save(origin)).status, 200)
  assert.equal((await control('restart')).state, 'running')
  const note = await fetch(url)
  assert.equal((await note.json()).content, content)
  assert.equal((await control('stop')).state, 'stopped')
  assert.equal((await fetch(assistant)).status, 503)
  await assert.rejects(fetch(origin + '/health'))
})

test('Read 选段笔记按需启动 Note，保存到对应的 Markdown，重启后仍可读，手动停止后不唤醒', {
  skip: !existsSync(join(root, 'backend/src/note/frontend/vendor/MANIFEST.json')) && '请先运行 npm run setup:note',
  timeout: 45000,
}, async t => {
  const data = await mkdtemp(join(tmpdir(), 'yy-read-note-'))
  const previous = { YY_NOTE_PORT: process.env.YY_NOTE_PORT, YY_NOTE_DATA: process.env.YY_NOTE_DATA,
    YY_NOTE_ORCA_DISABLED: process.env.YY_NOTE_ORCA_DISABLED }
  process.env.YY_NOTE_PORT = '0'
  process.env.YY_NOTE_DATA = data
  process.env.YY_NOTE_ORCA_DISABLED = '1'
  const host = await workspace([createNoteService()])
  t.after(async () => {
    await host.close()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(data, { recursive: true, force: true })
  })
  const base = host.origin + '/api/note/read-notes/'
  const url = base + 'a'.repeat(32)
  const draft = {id:'b'.repeat(32),title:'同名论文',filename:'paper.pdf',quote:'Research',page:2,
    rects:[{page:2,x:0.1,y:0.2,w:0.3,h:0.02}],text:'留作比较'}
  const save = (body, headers=host.headers) => fetch(url, {method:'POST',headers,body:JSON.stringify(body)})
  const remove = (body, headers=host.headers, target=url) => fetch(target, {
    method:'DELETE',headers,body:JSON.stringify(body),
  })
  assert.equal((await fetch(base + 'index.md')).status, 404)
  assert.equal((await save(draft, {...host.headers,origin:'https://other.example'})).status, 403)
  assert.equal((await remove(draft, {...host.headers,origin:'https://other.example'})).status, 403)
  assert.equal((await remove(draft, {origin:host.origin,'content-type':'application/json'})).status, 403)
  assert.equal((await remove(draft, {...host.headers,'sec-fetch-site':'cross-site'})).status, 403)
  assert.equal((await remove(draft, host.headers, host.origin + '/api/note/agent')).status, 405)
  assert.equal((await remove(draft, host.headers, host.url('note'))).status, 405)
  assert.equal((await remove(draft, host.headers, base + 'index.md')).status, 404)
  assert.equal((await remove({text:'x'.repeat(256 * 1024)})).status, 413)
  assert.equal((await host.control('note')).state, 'idle')
  assert.deepEqual(await (await fetch(url)).json(), {items:[],path:null})
  assert.equal((await host.control('note')).state, 'running')
  assert.equal((await save(draft, {...host.headers,'x-yy-action':'0'})).status, 403)
  const first = await (await save(draft)).json()
  assert.equal(first.text, draft.text)
  assert.deepEqual(await (await save(draft)).json(), first)
  assert.equal((await save({...draft,previousText:'过期的内容',text:'修改'})).status,409)
  await host.control('note','restart')
  const result = await (await fetch(url)).json()
  assert.deepEqual(result.items, [first])
  assert.match(result.path,/^个人笔记\/Read个人笔记\/[^/]+\.md$/)
  assert.match(await readFile(join(data, result.path),'utf8'),/留作比较/)
  for (const file of ['index.md','logs.md']) assert.ok((await readFile(join(data,file),'utf8')).includes(result.path))
  assert.deepEqual(await (await fetch(base + 'c'.repeat(32))).json(), {items:[],path:null})
  assert.equal((await remove(first, {...host.headers,'content-type':'text/plain'})).status, 415)
  assert.equal((await remove(first, host.headers, url + '?path=other.md')).status, 400)
  assert.equal((await remove({...first,path:'other.md'})).status, 422)
  assert.equal((await remove({...first,text:'旧的笔记'})).status, 409)
  assert.deepEqual(await (await fetch(url)).json(), result)
  const response = await remove(result.items[0])
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), {deleted:true,id:first.id})
  const content = await readFile(join(data,result.path),'utf8')
  assert.match(content, /# 同名论文/)
  assert.doesNotMatch(content, /留作比较|Research|## 第 2 页|YY:Read:selection/)
  assert.deepEqual(await (await fetch(url)).json(), {items:[],path:result.path})
  assert.equal((await remove(first)).status,409)
  await host.control('note','stop')
  assert.equal((await fetch(url)).status, 503)
  assert.equal((await save(draft)).status, 503)
  assert.equal((await remove(first)).status, 503)
})

test('Note 初始化科研库、关联论文引用，并按 Write 项目 ID 隔离思路', {
  skip: !existsSync(join(root, 'backend/src/note/frontend/vendor/MANIFEST.json')) && '请先运行 npm run setup:note',
  timeout: 45000,
}, async t => {
  const data = await mkdtemp(join(tmpdir(), 'yy-research-note-'))
  const previous = { YY_NOTE_PORT: process.env.YY_NOTE_PORT, YY_NOTE_DATA: process.env.YY_NOTE_DATA }
  process.env.YY_NOTE_PORT = '0'
  process.env.YY_NOTE_DATA = data
  const host = await workspace([createNoteService()])
  t.after(async () => {
    await host.close()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(data, { recursive: true, force: true })
  })
  const ownGuide = '# 原有规则\n'
  await writeFile(join(data, 'AGENTS.md'), ownGuide)
  await mkdir(join(data, '个人笔记'))
  await writeFile(join(data, '个人笔记', '手稿.md'), '原文')
  const start = async action => 'http://' + (await host.control('note', action)).address
  let origin = await start('start')
  async function api(path, body, expected = 200) {
    const response = await fetch(origin + '/api/' + path, body === undefined ? {} : {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const result = await response.json()
    assert.equal(response.status, expected, JSON.stringify(result))
    return result
  }
  const folders = ['元数据', '论文', '方法', '引用', '思路', '个人笔记', '个人笔记/Agent日记', '个人笔记/日记', '个人笔记/Read个人笔记']
  assert.deepEqual((await api('notes')).folders.sort(), folders.sort())
  assert.equal((await api('notes/AGENTS.md')).content, ownGuide)
  assert.equal((await api('notes/个人笔记/手稿.md')).content, '原文')
  const register = async name => (await api('notes/' + name + '.md')).content
  const initialIndex = await register('index')
  const initialLog = await register('logs')
  assert.match(initialIndex, /个人笔记\/手稿\.md/)
  assert.doesNotMatch(initialIndex + initialLog, /原文/)
  assert.match(initialLog, /- \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} · 建立/)
  await api('notes/个人笔记/手稿.md', { content: '冲突', base_hash: 'stale' }, 409)
  assert.equal(await register('logs'), initialLog)
  await writeFile(join(data, 'index.md'), initialIndex.replaceAll('\n', '\r\n') + '\r\n手写用途\r\n')
  await api('notes/logs.md', { content: initialLog + '\n手写记录\n' })
  await api('notes/个人笔记/新笔记.md', { content: '' })
  assert.equal((await api('notes/个人笔记/新笔记.md')).frontmatter.source, '本人')
  await api('notes/个人笔记/新笔记.md', { content: '用户撰写的正文' })
  await api('notes/move', { oldPath: '个人笔记/新笔记.md', newPath: '个人笔记/改名.md' })
  const afterMove = await register('index')
  assert.match(afterMove, /个人笔记\/改名\.md/)
  assert.match(afterMove, /手写用途/)
  assert.doesNotMatch(afterMove, /新笔记\.md/)
  const deleted = await fetch(origin + '/api/notes/个人笔记/改名.md', { method: 'DELETE', headers: { origin } })
  assert.equal(deleted.status, 200)
  assert.doesNotMatch(await register('index'), /改名\.md/)
  const afterDelete = await register('logs')
  assert.match(afterDelete, /手写记录[\s\S]*新增 · .*新笔记.md[\s\S]*更新 · .*新笔记.md[\s\S]*移出索引 · .*改名.md/)
  assert.doesNotMatch(afterDelete, /用户撰写的正文|更新 · .?(index|logs)\.md/)
  const citation = '引用/张-2026-消融.md'
  const paper = '论文/相关工作.md'
  for (const [path, link] of [[citation, '[[论文/相关工作|阅读记录]]'], [paper, '[[引用/张-2026-消融|表 2]]']]) {
    const { content } = await api('notes/' + path, { content: '' })
    await api('notes/' + path, { content: content + link })
  }
  const entry = await api('notes/' + citation)
  assert.equal(entry.frontmatter.type, '引用')
  assert.deepEqual(entry.frontmatter.tags, ['引用'])
  assert.equal(entry.frontmatter.locator, '')
  assert.ok(entry.backlinks.some(item => item.path === paper))
  assert.ok((await api('graph')).edges.some(edge => edge.source === paper && edge.target === citation))
  assert.equal((await api('notes/' + paper)).frontmatter.read_id, '')
  await mkdir(join(data, 'Wiki'))
  await api('notes/Wiki/人工补充.md', { content: '' })
  const manual = await api('notes/Wiki/人工补充.md')
  assert.equal(manual.frontmatter.type, 'Wiki')
  assert.doesNotMatch(manual.content, /<!-- YY:小记 Wiki -->/)
  await api('notes')
  await writeFile(join(data, 'Wiki', '索引.md'), '# 索引\n\n[[论文/相关工作]]')
  assert.ok((await api('notes?refresh=true')).notes.some(n => n.path === 'Wiki/索引.md'))
  assert.match(await register('index'), /Wiki\/索引.md/)
  const refreshedLog = await register('logs')
  assert.match(refreshedLog, /新增 · .*Wiki\/索引.md/)
  await api('notes?refresh=true')
  assert.equal(await register('logs'), refreshedLog)

  const sync = 'plugins/research_notes/projects'
  const first = { id: 'a'.repeat(32), name: '同题' }
  const second = { id: 'b'.repeat(32), name: '同题' }
  await api(sync, [{ ...first, body: '不能传正文' }], 422)
  await api(sync, [{ ...first, id: '../fake' }], 422)
  assert.equal((await api(sync, [first, second, first])).created, 2)
  const ideas = (await api('notes')).folders.filter(path => path.startsWith('思路/'))
  assert.equal(ideas.length, 2)
  const path = 'notes/思路/同题/实验计划.md'
  await api(path, { content: '' })
  const info = (await api(path)).frontmatter
  assert.equal(info.project, '同题')
  assert.equal(info.write_project_id, first.id)
  assert.equal(info.type, '思路')
  await api(path, { content: '原计划' })
  assert.equal((await api(sync, [{ ...first, name: '修改后的题目' }])).created, 0)
  assert.equal((await api(path)).content, '原计划')
  assert.equal((await api('notes')).folders.filter(path => path.startsWith('思路/')).length, 2)
  await rename(join(data, '方法'), join(data, '我的方法'))
  const beforeRestart = await register('logs')
  origin = await start('restart')
  assert.equal(await register('logs'), beforeRestart)
  assert.equal((await api('notes')).folders.includes('方法'), false)
  assert.equal(await readFile(join(data, 'AGENTS.md'), 'utf8'), ownGuide)
  assert.equal((await api(sync, [first, second])).created, 0)
  const editedIndex = (await register('index')).replace('文件路径', '手工修改的表头')
  await api('notes/index.md', { content: editedIndex })
  await api('notes/论文/新资料.md', { content: '保存成功' })
  assert.equal(await register('index'), editedIndex)
})

test('Note 升级旧版指南保留原日期、目录和已有同名文件', {
  skip: !existsSync(join(root, 'backend/src/note/frontend/vendor/MANIFEST.json')) && '请先运行 npm run setup:note',
  timeout: 45000,
}, async t => {
  const data = await mkdtemp(join(tmpdir(), 'yy-note-upgrade-'))
  const previous = { YY_NOTE_PORT: process.env.YY_NOTE_PORT, YY_NOTE_DATA: process.env.YY_NOTE_DATA }
  process.env.YY_NOTE_PORT = '0'
  process.env.YY_NOTE_DATA = data
  const host = await workspace([createNoteService()])
  t.after(async () => {
    await host.close()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(data, { recursive: true, force: true })
  })
  const template = await readFile(join(root, 'backend/src/note/plugins/research_guide.md'), 'utf8')
  const old = template.replaceAll('\r\n', '\n').split('\n## 维护文件索引与更新日志')[0]
    .replace(/## 小记整理的 Wiki[\s\S]+?(?=## 每篇 Markdown)/, '')
    .replace('{{created}}', '2026-12-19T09:00:00+08:00')
  await writeFile(join(data, '.yy-research-initialized'), '')
  await writeFile(join(data, 'AGENTS.md'), old)
  await writeFile(join(data, 'index.md'), '我的文件目录')
  await writeFile(join(data, 'logs.md'), '我的日志')
  await host.control('note', 'start')
  await host.control('note', 'restart')
  const guide = await readFile(join(data, 'AGENTS.md'), 'utf8')
  assert.ok(guide.startsWith(old))
  assert.equal(guide.match(/## 维护文件索引与更新日志/g)?.length, 1)
  assert.match(guide, /index\.md.*logs\.md/)
  assert.equal(existsSync(join(data, '方法')), false)
  assert.equal(await readFile(join(data, 'index.md'), 'utf8'), '我的文件目录')
  assert.equal(await readFile(join(data, 'logs.md'), 'utf8'), '我的日志')
})

test('停止前核对后台任务与实时设备，撤销失败保留旧实例，退出期间禁止重启', { timeout: 15000 }, async () => {
  // Use the real private HTTP transport, with no Orca process, pairing or user data.
  let busy = true, live = true, refuse = true, launches = 0, exits = 0
  const release = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const worker = createServer(async (req, res) => {
    assert.equal(req.headers['x-yy-write-token'], 'internal')
    if (req.url !== '/_yy/service') {
      assert.equal(req.headers['x-yy-control'], undefined)
      return res.end('ok')
    }
    assert.equal(req.headers['x-yy-control'], '1')
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      const { confirmLive } = JSON.parse(body)
      if (!busy && confirmLive && !refuse) {
        pending.resolve()
        await release.promise
        live = false
      }
      if (live || busy) res.statusCode = 409
    }
    res.end(JSON.stringify({ busy, live, token: 'not public', pid: 12345, address: 'spoofed:1' }))
  })
  const port = await listen(worker)
  const launch = () => {
    if (++launches === 1) throw new Error('private detail')
    const closed = Promise.withResolvers()
    return {
      ready: Promise.resolve({ name: 'write', port, token: 'internal' }),
      closed: closed.promise,
      async stop() { exits++; closed.resolve(0); return 0 },
    }
  }
  const host = await workspace([createPythonService('write', () => 1024, launch)])
  const control = (...args) => host.control('write', ...args)
  try {
    const failed = await control('start', 503)
    assert.equal(failed.state, 'error')
    assert.doesNotMatch(failed.detail, /private detail/)
    const address = '127.0.0.1:' + port
    assert.equal((await control('start')).address, address)
    assert.deepEqual(await control(), { state: 'running', busy: true, live: true, address })
    assert.equal((await control('stop', 409, { confirmLive: true })).busy, true)
    busy = false
    assert.equal((await control('restart', 409)).live, true)
    assert.equal((await control('stop', 409, { confirmLive: true })).state, 'running')
    assert.equal(exits, 0)
    const business = host.origin + '/api/write/projects'
    assert.equal(await (await fetch(business, { headers: { 'x-yy-control': '1' } })).text(), 'ok')
    refuse = false
    const result = control('restart', 200, { confirmLive: true })
    await pending.promise
    assert.equal((await control()).state, 'restarting')
    assert.equal((await control('restart', 409)).state, 'restarting')
    assert.equal((await fetch(business)).status, 503)
    const closing = host.shutdown()
    release.resolve()
    await closing
    assert.equal((await result).state, 'stopped')
    assert.equal(launches, 2)
    assert.equal(exits, 1)
  } finally {
    release.resolve()
    await host.close()
    await close(worker)
  }
})

test('端口占用时不更换端口、不转发给已有进程，释放后可在原端口重试', {
  skip: !existsSync(python) && '请先运行 npm run setup:read',
  timeout: 30000,
}, async t => {
  const data = await mkdtemp(join(tmpdir(), 'yy-port-'))
  let requests = 0
  const other = createServer((_req, res) => { requests++; res.end('other') })
  const port = await listen(other)
  const settings = { YY_READ_DATA: data, YY_READ_PORT: String(port), YY_READ_ORCA_DISABLED: '1' }
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]))
  Object.assign(process.env, settings)
  const host = await workspace([createReadService()])
  t.after(async () => {
    await host.close()
    if (other.listening) await close(other)
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    assert.equal(dirname(data), resolve(tmpdir()))
    assert.match(basename(data), /^yy-port-[a-zA-Z0-9]+$/)
    await rm(data, { recursive: true })
  })
  const failed = await host.control('read', 'start', 503)
  assert.equal(failed.state, 'error')
  assert.ok(failed.detail.includes('127.0.0.1:' + port))
  assert.match(failed.detail, /占用/)
  const items = host.origin + '/api/read/items'
  assert.equal((await fetch(items)).status, 503)
  assert.equal(requests, 0)
  assert.ok(other.listening)
  await close(other)
  assert.equal((await host.control('read', 'start')).address, '127.0.0.1:' + port)
  assert.deepEqual(await (await fetch(items)).json(), [])
})

test('Read 与 Write 独立启停，停止后业务请求不偷启，重启等待进程退出并保留资料', {
  skip: !existsSync(python) && '请先运行 npm run setup:write',
  timeout: 90000,
}, async () => {
  const temp = resolve(tmpdir())
  const data = await mkdtemp(join(temp, 'yy-lifecycle-'))
  // Parallel CI runs use two isolated fixed ports. To check the production
  // defaults locally, run this test alone with YY_TEST_FIXED_PORTS=1.
  const defaults = process.env.YY_TEST_FIXED_PORTS === '1'
  const readSocket = createServer()
  const writeSocket = createServer()
  const readerPort = defaults ? 6770 : await listen(readSocket)
  const writerPort = defaults ? 6771 : await listen(writeSocket)
  if (!defaults) await Promise.all([close(readSocket), close(writeSocket)])
  const env = { YY_READ_DATA: join(data, 'Read'), YY_WRITE_DATA: join(data, 'Write'),
    YY_READ_ORCA_DISABLED: '1', YY_WRITE_ORCA_DISABLED: '1',
    YY_READ_PORT: String(readerPort), YY_WRITE_PORT: String(writerPort) }
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  if (defaults) {
    delete process.env.YY_READ_PORT
    delete process.env.YY_WRITE_PORT
  }
  const children = []
  const track = ({ process }) => children.push(process)
  const spawns = channel('child_process')
  spawns.subscribe(track)
  let host, upload
  try {
    host = await workspace([createReadService(), createWriteService()])
    const write = (...args) => host.control('write', ...args)
    const read = (...args) => host.control('read', ...args)
    const projects = host.origin + '/api/write/projects'
    const items = host.origin + '/api/read/items'
    assert.equal((await write()).state, 'idle')
    assert.equal((await read()).state, 'idle')
    assert.equal(children.length, 0)
    const writer = await write('start')
    assert.equal(writer.state, 'running')
    assert.equal(writer.address, '127.0.0.1:' + writerPort)
    assert.equal((await write('start')).address, writer.address)
    assert.notEqual('http://' + writer.address, host.origin)
    // The displayed address must be the actual listener, still protected by the worker token.
    assert.equal((await fetch('http://' + writer.address + '/api/write/projects')).status, 403)
    assert.equal(children.length, 1)
    assert.equal((await fetch(items)).status, 200)
    assert.equal(children.length, 2)
    const reader = await read()
    assert.equal(reader.address, '127.0.0.1:' + readerPort)
    assert.notEqual(reader.address, writer.address)
    assert.equal((await fetch('http://' + reader.address + '/api/read/items')).status, 403)
    const created = await fetch(projects, { method: 'POST', headers: host.headers, body: '{"name":"临时论文"}' })
    assert.equal(created.status, 201)
    const original = await created.json()
    // A partial upload keeps a real request active until its final byte.
    const done = new Promise((resolve, reject) => {
      upload = request(projects, { method: 'POST', headers: { ...host.headers, 'content-length': 2 } },
        response => { response.resume(); resolve(response.statusCode) })
      upload.on('error', reject)
      upload.write('{')
    })
    for (let i = 0; i < 20 && !(await write()).busy; i++) await delay(25)
    assert.equal((await write('stop', 409)).busy, true)
    assert.equal((await write('restart', 409)).busy, true)
    upload.end('}')
    assert.equal(await done, 422)
    const restarted = await write('restart')
    assert.equal(restarted.state, 'running')
    assert.equal(restarted.address, writer.address)
    assert.equal((await write()).address, restarted.address)
    assert.equal((await read()).address, reader.address)
    assert.equal((await fetch('http://' + restarted.address + '/api/write/projects')).status, 403)
    assert.equal(children.length, 3)
    assert.equal(children[0].exitCode, 0)
    assert.equal(children[1].exitCode, null)
    assert.equal((await (await fetch(projects)).json())[0].id, original.id)
    assert.equal((await read('stop')).state, 'stopped')
    assert.equal(children[1].exitCode, 0)
    assert.equal((await fetch(items)).status, 503)
    assert.equal((await fetch(projects)).status, 200)
    assert.equal((await write('stop')).state, 'stopped')
    assert.equal((await fetch(projects)).status, 503)
    assert.equal(children.length, 3)
    assert.equal((await read('start')).address, reader.address)
    assert.equal((await fetch(items)).status, 200)
    assert.equal((await write()).state, 'stopped')
    await host.shutdown()
    assert.deepEqual(children.map(child => child.exitCode), [0, 0, 0, 0])
  } finally {
    spawns.unsubscribe(track)
    upload?.destroy()
    await host?.close()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    assert.equal(dirname(data), temp)
    assert.match(basename(data), /^yy-lifecycle-[a-zA-Z0-9]+$/)
    await rm(data, { recursive: true })
  }
})
