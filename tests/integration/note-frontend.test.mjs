import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { activeProjects, ensureNote, noteOrigin } from '../../frontend/src/plugins/note/service.ts'

const signal = new AbortController().signal
const running = { state: 'running', address: '127.0.0.1:6772' }

test('Note 不唤醒 Write，只传可用论文的名称和 ID', async t => {
  let state = 'idle', lists = 0
  const project = { name: '论文 A', id: 'a'.repeat(32) }
  const item = { ...project, kind: 'project', deleted: false, main: 'private.tex', revision: 'secret' }
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    assert.equal(options.method, undefined)
    if (path === '/api/yy/services/write') return Response.json({ state })
    assert.equal(path, '/api/write/projects')
    lists++
    return Response.json([item, { ...item, kind: 'folder' }, { ...item, deleted: true },
      { ...item, recoveryPending: true }, { ...item, id: '../x' }])
  })
  assert.deepEqual(await activeProjects(signal), [])
  state = 'stopped'
  assert.deepEqual(await activeProjects(signal), [])
  assert.equal(lists, 0)
  state = 'running'
  assert.deepEqual(await activeProjects(signal), [project])
  assert.equal(lists, 1)
})

test('Note 仅首次进入空闲服务时启动，保留用户的停止选择', async t => {
  let state = 'idle'
  let starts = 0
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    assert.equal(path, '/api/yy/services/note')
    assert.equal(options.redirect, 'error')
    if (options.method === 'POST') {
      assert.equal(options.headers['X-YY-Action'], '1')
      assert.deepEqual(JSON.parse(options.body), { action: 'start' })
      starts++
      state = 'running'
    }
    return Response.json(state === 'running' ? running : { state })
  })
  await assert.rejects(ensureNote(signal, 'check'), /启动/)
  await ensureNote(signal, 'visit')
  await ensureNote(signal, 'visit')
  assert.equal(starts, 1)
  state = 'stopped'
  await assert.rejects(ensureNote(signal, 'visit'), /启动/)
  assert.equal(starts, 1)
  await ensureNote(signal, 'retry')
  assert.equal(starts, 2)
})

test('Note 拒绝未知地址、失败探测、旧版工作台返回的 HTML 和过时的请求结果', async t => {
  assert.equal(noteOrigin, 'http://127.0.0.1:6772')
  let response
  t.mock.method(globalThis, 'fetch', async () => response)
  for (const address of ['127.0.0.1:6771', '127.0.0.1:6772@example.org', undefined]) {
    response = Response.json({ ...running, address })
    await assert.rejects(ensureNote(signal, 'visit'), /地址/)
  }
  response = Response.json(running, { status: 503 })
  await assert.rejects(ensureNote(signal, 'check'))
  response = new Response('<html></html>')
  await assert.rejects(ensureNote(signal, 'visit'))
  response = Response.json(running)
  await assert.rejects(ensureNote(AbortSignal.abort(), 'visit'), { name: 'AbortError' })
})

const source = readFileSync(new URL('../../backend/src/note/frontend/bridge.js', import.meta.url), 'utf8')
const appSource = readFileSync(new URL('../../backend/src/note/frontend/app.js', import.meta.url), 'utf8')
function editor({ locale, standalone = false, blocked = false, fetch } = {}) {
  const localStorage = {
    getItem(key) {
      if (blocked) throw Error('storage unavailable')
      return key === 'locale' ? locale : null
    },
    setItem(key, value) { assert.equal(key, 'locale'); locale = value },
  }
  let handle
  const window = {
    Alpine: { $data: () => app },
    addEventListener(name, handler) { assert.equal(name, 'message'); handle = handler },
  }
  window.parent = standalone ? window : {}
  const document = {
    addEventListener(name) {
      assert.ok(standalone)
      assert.equal(name, 'DOMContentLoaded')
    },
  }
  const app = runInNewContext(appSource + '\nnoteApp()', {
    window, localStorage: { getItem: () => null }, document: {}, fetch, clearTimeout, setTimeout, TextEncoder, crypto,
  })
  app.saveNote = () => assert.fail('不应代替用户保存')
  runInNewContext(source, { window, localStorage, document, TextEncoder, crypto })
  async function check(event = {}) {
    let result
    const port = { postMessage(data) { result = structuredClone(data) }, close() {} }
    await handle?.({
      origin: 'http://127.0.0.1:5173', source: window.parent,
      data: { type: 'yy:note:can-stop' }, ports: [port], ...event,
    })
    return result
  }
  return { locale, check, app, window }
}

test('Note 初次显示中文，保留已有语言，保存检查仅限嵌入的 YY 父窗口', async () => {
  const standalone = editor({ standalone: true })
  assert.equal(standalone.locale, 'zh-CN')
  assert.equal(await standalone.check(), undefined)
  assert.equal(editor({ locale: 'fr-FR' }).locale, 'fr-FR')
  const { check } = editor({ blocked: true })
  assert.equal(await check({ origin: 'http://127.0.0.1:6770' }), undefined)
  assert.equal(await check({ source: {} }), undefined)
  assert.equal(await check({ data: {} }), undefined)
  assert.deepEqual(await check({ origin: 'http://localhost:5173' }), { saved: true })
})

test('Note 仅回复保存状态，识别未保存文本、并发写入、冲突和绘图', async () => {
  const { app, check } = editor()
  app.currentNote = '论文.md'
  app.noteContent = '第一行\r\n第二行\r'
  app.noteBaseHash = createHash('sha256').update('第一行\n第二行\n').digest('hex')
  assert.deepEqual(await check(), { saved: true })
  for (const key of ['isSaving', '_saveConflictOpen', '_saveQueued', '_drawingSaveInFlight',
    '_drawingSaveQueued', '_drawingAutosaveTimeout', 'drawingTextActive', 'drawingIsPointerDown']) {
    app[key] = true
    assert.deepEqual(await check(), { saved: false })
    app[key] = false
  }
  const pending = check()
  app.noteContent += '新段落'
  assert.deepEqual(await pending, { saved: false })
  assert.deepEqual(await check(), { saved: false })
})

const context = { type: 'yy:note:context' }
const refresh = { type: 'yy:note:refresh' }
const openNote = { type: 'yy:note:open', path: '方法/主题 #1.md' }

// Exercise the real NoteDiscovery loaders, including the guard after response.json().
// Only the HTTP responses, browser UI and rendering cycle are simulated.
function notebook(fetch) {
  const { app, check, window } = editor({ fetch })
  const warnings = [], history = []
  const record = (_state, _title, url) => history.push(url)
  window.history = { pushState: record, replaceState: record }
  Object.assign(app, {
    currentNote: '论文/草稿.md',
    noteContent: '私有正文',
    noteBaseHash: createHash('sha256').update('私有正文').digest('hex'),
    toast: text => warnings.push(text),
    $nextTick() {}, closeMediaViewer() {}, extractOutline() {}, parseMetadata() {},
    expandFolderForNote() {}, loadTags() {},
    saveNote() { warnings.push('小记不应代替用户保存') },
  })
  return { app, check, warnings, history, window }
}

test('小记只接收已保存笔记的路径，未保存时不发送路径，始终不发送正文', async () => {
  const { app, check } = notebook()
  assert.deepEqual(await check({ data: context }), { saved: true, path: app.currentNote })
  assert.deepEqual(await check(), { saved: true })
  app.noteContent += '新段落'
  assert.deepEqual(await check({ data: context }), { saved: false })
  app.currentNote = ''
  assert.deepEqual(await check({ data: context }), { saved: true })
})

test('小记跨源、非父窗口消息不能查询上下文、刷新库或打开笔记，禁止危险链接', async () => {
  const requests = []
  const { check, app } = notebook(url => requests.push(url))
  for (const data of [context, refresh, openNote]) {
    for (const invalid of [{ origin: 'http://127.0.0.1:5174' }, { origin: 'null' }, { source: {} }]) {
      assert.equal(await check({ data, ...invalid }), undefined)
    }
  }
  for (const path of ['../外部.md', '方法/../外部.md', '.git/a.md', '方法//a.md', '/a.md',
    'C:\\草稿.md', '方法\\文件.md', 'http://example.org/a.md', 'javascript:a.md', 'a\x00.md', 'a.pdf', null]) {
    await check({ data: { ...openNote, path } })
  }
  assert.deepEqual(requests, [])
  assert.equal(app.currentNote, '论文/草稿.md')
})

test('小记完成后仅刷新目录，保留未保存草稿，点击笔记链接时重新检查保存状态', async () => {
  const requests = []
  const { app, check, warnings } = notebook(url => {
    requests.push(url)
    return Response.json({ notes: [{ path: openNote.path, type: 'note', name: '主题 #1' }] })
  })
  assert.equal((await check({ data: context })).saved, true)
  app.noteContent = '正在写的新段落'
  await check({ data: refresh, ports: [] })
  assert.equal(app.notes[0].path, openNote.path)
  assert.deepEqual(warnings, [])
  await check({ data: openNote, ports: [] })
  assert.deepEqual(requests, ['/api/notes?refresh=true'])
  assert.match(warnings[0], /先保存/)
  assert.equal(app.currentNote, '论文/草稿.md')
  assert.equal(app.noteContent, '正在写的新段落')
})

const revisit = { type: 'yy:note:refresh', indexOnly: true }
const indexPath = '/api/notes/index.md'
const listPath = '/api/notes?refresh=true'
const indexList = name => Response.json({ notes: [{ path: name + '.md', type: 'note', name }] })
const indexBody = content => ({
  path: 'index.md', content, hash: createHash('sha256').update(content).digest('hex'),
  backlinks: [{ path: '论文/文章.md' }],
})

test('小记完成和重新进入 Note 时仅原位更新根索引，保留滚动、选区和导航历史', async () => {
  for (const data of [refresh, revisit]) {
    const requests = []
    const { app, check, history, warnings } = notebook(url => {
      requests.push(url)
      return url === listPath ? indexList('index') : Response.json(indexBody('新清单 [[论文/文章]]'))
    })
    const editor = { scrollTop: 150, selectionStart: 2, selectionEnd: 4,
      setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end } }
    const previewContainer = { scrollTop: 234 }
    Object.assign(app, {
      currentNote: 'index.md', _domCache: { editor, previewContainer },
      undoHistory: [{ content: '之前的手写记录' }, { content: app.noteContent }],
      $nextTick(callback) {
        editor.scrollTop = editor.selectionStart = editor.selectionEnd = previewContainer.scrollTop = 0
        callback()
      },
    })
    await check({ data })
    assert.deepEqual(requests, [listPath, indexPath])
    assert.equal(app.currentNote, 'index.md')
    assert.equal(app.noteContent, '新清单 [[论文/文章]]')
    assert.equal(app.backlinks[0].path, '论文/文章.md')
    assert.equal(app.undoHistory[0].content, '之前的手写记录')
    assert.equal(app.undoHistory[1].content, app.noteContent)
    assert.equal((await check()).saved, true)
    assert.deepEqual([editor.scrollTop, editor.selectionStart, editor.selectionEnd, previewContainer.scrollTop],
      [150, 2, 4, 234])
    assert.deepEqual(history, [])
    assert.deepEqual(warnings, [])
  }
})

test('重入不刷新普通笔记或子目录同名索引，手动重载根索引页面会先刷新磁盘清单', async () => {
  const requests = []
  const { app, check, window } = notebook(url => { requests.push(url); return indexList('index') })
  await check({ data: revisit })
  app.currentNote = '个人笔记/Agent日记/index.md'
  await check({ data: revisit })
  assert.deepEqual(requests, [])
  app.currentNote = ''
  for (const pathname of ['/index', '/index.md', '/']) {
    window.location = { pathname }
    await app.loadNotes()
  }
  assert.deepEqual(requests, [listPath, listPath, '/api/notes'])
})

test('根索引刷新遇到未保存内容、保存冲突、请求中编辑或切换笔记时不覆盖编辑器', async () => {
  for (const stage of ['edited', 'isSaving', '_saveQueued', '_saveConflictOpen', 'hasPendingHistoryChanges',
    'fetch', 'json', 'navigation', 'missing']) {
    const requests = []
    const { app, check, history, warnings } = notebook(async url => {
      requests.push(url)
      if (url === listPath) return indexList('index')
      if (url === '/api/notes/new.md') return Response.json({ content: '新笔记' })
      if (stage === 'missing') return new Response(null, { status: 404 })
      if (stage === 'navigation') await app.loadNote('new.md')
      if (stage === 'fetch') app.noteContent += '输入'
      return { ok: true, async json() {
        if (stage === 'json') app.noteContent += '输入'
        return indexBody('外部清单')
      } }
    })
    app.currentNote = 'index.md'
    if (stage === 'edited') app.noteContent += '输入'
    else if (Object.hasOwn(app, stage)) app[stage] = true
    await check({ data: refresh })
    if (stage === 'navigation') {
      assert.equal(app.currentNote, 'new.md')
      assert.equal(app.noteContent, '新笔记')
      assert.deepEqual(history, ['/new'])
    } else {
      assert.equal(app.currentNote, 'index.md')
      assert.equal(app.noteContent, ['edited', 'fetch', 'json'].includes(stage) ? '私有正文输入' : '私有正文')
      assert.deepEqual(history, [])
    }
    if (!['navigation', 'missing', 'fetch', 'json'].includes(stage)) assert.deepEqual(requests, [listPath])
    assert.deepEqual(warnings, [])
  }
})

test('根索引并发刷新时，迟到的清单或正文不能覆盖较新的结果', async () => {
  for (const paused of [listPath, indexPath]) {
    let first = true
    const entered = Promise.withResolvers()
    const work = Promise.withResolvers()
    const { app, check } = notebook(async url => {
      const older = first
      if (url === paused && first) {
        first = false
        entered.resolve()
        await work.promise
      }
      const name = older ? '旧' : '新'
      return url === listPath ? indexList(name) : Response.json(indexBody(name))
    })
    app.currentNote = 'index.md'
    const slow = check({ data: revisit })
    await entered.promise
    await check({ data: refresh })
    work.resolve()
    await slow
    assert.equal(app.noteContent, '新')
    assert.equal(app.notes[0].name, '新')
  }
})

test('小记打开有效链接，路径分段编码，404 或请求与解析期间的编辑均保留原笔记', async () => {
  for (const stage of ['saved', 'missing', 'fetch', 'json']) {
    const requests = []
    const { app, check, history, warnings } = notebook(async url => {
      requests.push(url)
      if (stage === 'missing') return new Response(null, { status: 404 })
      if (stage === 'fetch') app.noteContent += '新输入'
      return { ok: true, async json() {
        if (stage === 'json') app.noteContent += '新输入'
        return { content: '主题摘要' }
      } }
    })
    await check({ data: openNote, ports: [] })
    const path = openNote.path.split('/').map(encodeURIComponent).join('/')
    assert.deepEqual(requests, ['/api/notes/' + path])
    if (stage === 'saved') {
      assert.equal(app.currentNote, openNote.path)
      assert.equal(app.noteContent, '主题摘要')
      assert.deepEqual(history, ['/' + path.slice(0, -3)])
      assert.deepEqual(warnings, [])
    } else {
      assert.equal(app.currentNote, '论文/草稿.md')
      assert.equal(app.noteContent, stage === 'missing' ? '私有正文' : '私有正文新输入')
      assert.deepEqual(history, [])
    }
  }
})
