import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createNoteService } from '../../backend/src/note/service.mjs'

const root = resolve(import.meta.dirname, '../..')
test('Note 首次建库、切换时同步思路、保护草稿、自动保存及独立页面重读', {
  timeout: 55000,
  skip: !existsSync(join(root, 'backend/src/note/frontend/vendor/MANIFEST.json')) && '请先运行 npm run setup:note',
}, async t => {
  const data = await mkdtemp(join(tmpdir(), 'yy-native-note-'))
  const service = createNoteService()
  const host = createServer((req, res) => service(req, res, () => {
    if (req.url !== '/fixture') return res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><style>iframe{width:1360px;height:780px}</style><section></section>' +
      '<script src="/panel.js"></script><script>yyNote.mount(document.querySelector("section"))</script>')
  }))
  const previous = { YY_NOTE_PORT: process.env.YY_NOTE_PORT, YY_NOTE_DATA: process.env.YY_NOTE_DATA }
  process.env.YY_NOTE_PORT = '0'
  process.env.YY_NOTE_DATA = data
  let browser
  t.after(async () => {
    await browser?.close()
    await service.shutdown()
    host.close()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(data, { recursive: true, force: true })
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const origin = 'http://127.0.0.1:' + host.address().port
  const response = await fetch(origin + '/api/yy/services/note', {
    method: 'POST', headers: { origin, 'x-yy-action': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'start' }),
  })
  const result = await response.json()
  assert.equal(result.state, 'running', result.detail)
  const note = 'http://' + result.address
  const guide = await (await fetch(note + '/api/notes/AGENTS.md')).json()
  assert.equal(guide.frontmatter.type, '指南')
  assert.ok(Number.isFinite(Date.parse(guide.frontmatter.created)))
  assert.match(guide.content, /write_project_id/)
  assert.match(guide.content, /维护文件索引与更新日志/)
  for (const [file, type] of [['index.md', '索引'], ['logs.md', '日志']]) {
    const page = await (await fetch(note + '/api/notes/' + file)).json()
    assert.equal(page.frontmatter.type, type)
    assert.ok(Number.isFinite(Date.parse(page.frontmatter.created)))
    assert.match(page.content, /AGENTS\.md/)
  }
  const folders = ['元数据', '论文', '方法', '引用', '思路', '个人笔记']
  for (const folder of folders) assert.ok(guide.content.includes(folder))
  const [bundle] = await build({
    configFile: false, logLevel: 'silent',
    build: { write: false, lib: {
      entry: join(root, 'frontend/src/plugins/note/panel.ts'), name: 'yyNote', formats: ['iife'],
    } },
  })
  const panel = bundle.output.find(file => file.type === 'chunk' && file.isEntry).code
    .replaceAll('http://127.0.0.1:6772', note)
  const project = { kind: 'project', id: 'd'.repeat(32), name: '实验一', main: 'secret.tex', deleted: false }
  const projects = [project]
  browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  const page = await browser.newPage({ viewport: { width: 1440, height: 840 } })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  // Use a real loopback transport for Chromium's network checks, never a user's YY instance.
  await page.route('http://127.0.0.1:5173/**', route => {
    switch (new URL(route.request().url()).pathname) {
      case '/panel.js': return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: panel })
      case '/api/yy/services/note': return route.fulfill({ json: result })
      case '/api/note/agent': return route.fulfill({ json: { messages: [], busy: false } })
      case '/api/note/agent/catalog': return route.fulfill({ json: { state: 'missing', models: [], agents: [] } })
      case '/api/yy/services/write': return route.fulfill({ json: { state: 'running' } })
      case '/api/write/projects': return route.fulfill({ json: projects })
      default: return route.continue({ url: origin + '/fixture' })
    }
  })
  const synced = () => page.waitForResponse(r => r.url() === note + '/api/plugins/research_notes/projects')
  const first = synced()
  await page.goto('http://127.0.0.1:5173/')
  const frame = page.frameLocator('iframe')
  const initial = await first
  assert.deepEqual(initial.request().postDataJSON(), [{ name: project.name, id: project.id }])
  assert.equal((await initial.json()).created, 1)
  assert.equal(await frame.locator('a.yy-xiaoji').count(), 0)
  for (const folder of folders) await frame.getByText(folder, { exact: true }).first().waitFor()
  const saved = () => page.evaluate(target => new Promise(resolve => {
    const channel = new MessageChannel()
    channel.port1.onmessage = event => resolve(event.data)
    document.querySelector('iframe').contentWindow.postMessage({ type: 'yy:note:can-stop' }, target, [channel.port2])
    setTimeout(() => resolve({ timeout: true }), 2500)
  }), note)
  await frame.getByText('+ 新建', { exact: true }).first().click()
  await frame.getByText('新建笔记', { exact: true }).first().click()
  const input = frame.locator('#create-name-modal-input')
  await input.fill('实验记录')
  await input.press('Enter')
  const editor = frame.locator('#note-editor')
  await editor.waitFor()
  assert.match(await editor.inputValue(), /^---\ntitle: "实验记录"\n[\s\S]*domain: "待分类"/)
  assert.equal(await editor.evaluate(el => el.selectionStart === el.value.length), true)
  projects.push({ ...project, id: 'e'.repeat(32), name: '实验二' })
  const next = synced()
  await page.evaluate(() => { document.querySelector('section').hidden = true })
  await page.evaluate(() => { document.querySelector('section').hidden = false })
  assert.equal((await (await next).json()).created, 1)
  assert.match(await editor.inputValue(), /title: "实验记录"/)
  assert.ok((await (await fetch(note + '/api/notes')).json()).folders.includes('思路/实验二'))
  const content = '# 实验记录\n\n测试自动保存和 [[文献]] 关联。'
  const [savedRequest] = await Promise.all([
    page.waitForResponse(r => r.url().startsWith(note + '/api/notes/') &&
      r.request().method() === 'POST' && r.request().postDataJSON()?.content === content),
    (async () => {
      await editor.fill(content)
      assert.deepEqual(await saved(), { saved: false })
    })(),
  ])
  assert.equal(savedRequest.status(), 200)
  await frame.getByText(/已保存/).first().waitFor()
  assert.deepEqual(await saved(), { saved: true })
  assert.equal((await readFile(join(data, '实验记录.md'), 'utf8')).replaceAll('\r\n', '\n'), content)
  // An already open register must follow paper completion without reloading
  // the page. Exercise the actual GFM renderer and both directions of navigation.
  const notify = event => page.evaluate(({ event, target }) =>
    document.querySelector('iframe').contentWindow.postMessage(event, target), { event, target: note })
  await notify({ type: 'yy:note:open', path: 'index.md' })
  const preview = frame.locator('.markdown-preview')
  await preview.getByRole('link', { name: '实验记录', exact: true }).waitFor()
  const name = '同名 (v2) [100%] #1 ' + 'paper_'.repeat(14) + '.md'
  const paper = '---\ntitle: "检索 | 消融实验"\nyear: 2026\n---\n\n# 阅读摘要'
  await writeFile(join(data, '论文', name), paper)
  await writeFile(join(data, '引用', name), '---\ntitle: "证据"\n---\n\n# 原文摘录')
  await notify({ type: 'yy:note:refresh' })
  const back = frame.getByRole('button', { name: '← 返回总索引' })
  for (const [label, title] of [['检索 | 消融实验 · 2026', '阅读摘要'], ['证据', '原文摘录']]) {
    const target = preview.getByRole('link', { name: label, exact: true })
    await target.waitFor()
    assert.equal(await target.locator('xpath=ancestor::tr/td').count(), 4)
    assert.ok(await preview.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    await target.click()
    await preview.getByRole('heading', { name: title }).waitFor()
    await back.click()
    await preview.getByRole('heading', { name: '文件索引' }).waitFor()
  }
  assert.equal(await readFile(join(data, '论文', name), 'utf8'), paper)
  await page.goto(note + '/')
  await page.getByText('实验记录', { exact: true }).first().click()
  await page.waitForFunction(value => document.querySelector('#note-editor')?.value === value, content)
  const link = page.getByRole('link', { name: '打开小记' })
  const chatUrl = 'http://127.0.0.1:5173/index.html?plugin=note&panel=xiaoji'
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 740 })
    await link.waitFor()
    assert.equal(await link.getAttribute('href'), chatUrl)
    assert.match(await link.getAttribute('title'), /YY 工作台/)
    const bounds = await link.boundingBox()
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width && bounds.y >= 0 && bounds.y + bounds.height <= 740)
  }
  // Intercept the new tab's first request so this test never visits a real workbench.
  const navigations = []
  await page.context().route('http://127.0.0.1:5173/**', route => {
    navigations.push([route.request().url(), route.request().headers().referer])
    return route.fulfill({ contentType: 'text/html', body: '<title>YY</title>' })
  })
  const [chat] = await Promise.all([page.waitForEvent('popup'), link.click()])
  await chat.waitForLoadState()
  assert.equal(chat.url(), chatUrl)
  assert.deepEqual(navigations, [[chatUrl, undefined]])
  assert.equal(await chat.evaluate(() => window.opener === null), true)
  assert.equal(await page.locator('#note-editor').inputValue(), content)
  assert.deepEqual(errors, [])
})
