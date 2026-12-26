import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'
import { samplePDF } from '../fixtures/sample-pdf.mjs'

test('小译仅经确认连接实时译文，跨论文共享状态，连续预览和断开不重发选段', { timeout: 90000 }, async t => {
  const data = mkdtempSync(join(tmpdir(), 'yy-read-live-'))
  for (const key of Object.keys(process.env)) if (key.startsWith('YY_READ_')) delete process.env[key]
  process.env.YY_READ_DATA = data
  process.env.YY_READ_PORT = '0'
  process.env.YY_READ_ORCA_DISABLED = '1'
  const files = ['One', 'Two'].map(id => ({
    id, name: id + '.pdf', kind: 'pdf', parentId: null, bookmarks: [],
    size: 1024, pages: 12, modified: new Date().toISOString(), deleted: false,
  }))
  const providers = [
    { id: 'orca', name: 'Orca · 小译', kind: 'llm', models: ['default'], revision: 'test',
      configured: true, agent: 'codex', botMode: 'builtin', local: false },
    { id: 'google', name: 'Google 翻译', kind: 'engine', models: [], configured: false },
  ]
  const actions = []
  const streams = []
  const paintTimes = []
  const unexpected = []
  let state = { connected: false }
  let checks = 0
  let fail = false
  let holdConnection
  let browser, vite
  t.after(async () => {
    for (const stream of streams) stream.res.destroy()
    await browser?.close()
    await vite?.close()
    rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  // Use a real same-origin HTTP stream. Intercept every API before the YY
  // middleware so the test cannot reach a real Orca, provider or local library.
  const frame = value => JSON.stringify(value) + '\n'
  vite = await createServer({
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    cacheDir: join(data, 'vite'), logLevel: 'error',
    plugins: [{
      name: 'read-live-fixtures', enforce: 'pre',
      configureServer(server) {
        server.middlewares.use('/api', async (req, res) => {
          const json = body => {
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify(body))
          }
          if (req.url.startsWith('/orca/status')) return json({ available: false })
          if (req.url.startsWith('/read/providers')) return json(providers)
          if (req.url === '/read/xiaoshi' && req.method === 'GET') return json({ state: 'missing', hint: '' })
          if (/^\/read\/items\/(One|Two)\/annotations$/.test(req.url) && req.method === 'GET') return json([])
          if (req.url === '/read/items') return json(files)
          if (req.url === '/read/auto-summary' && req.method === 'GET')
            return json({ enabled: false, available: false, changed: false })
          if (req.url.startsWith('/note/read-notes/') && req.method === 'GET') return json({items:[]})
          if (req.url.startsWith('/read/items/')) {
            const id = req.url.split('/')[3]
            if (req.method === 'PATCH') return json(files.find(f => f.id === id))
            res.setHeader('Content-Type', 'application/pdf')
            return res.end(samplePDF(id))
          }
          if (req.url === '/read/translation-context/close') return json({})
          if (req.url === '/read/orca/live' && req.method === 'GET') {
            checks++
            return json(state)
          }
          if (req.method === 'POST') {
            const chunks = []
            for await (const chunk of req) chunks.push(chunk)
            const body = JSON.parse(Buffer.concat(chunks))
            if (req.url === '/read/orca/live') {
              actions.push([body, req.headers['x-yy-action'], req.headers['content-type']])
              if (body.connect && holdConnection) await holdConnection
              if (fail) {
                res.statusCode = 503
                return json({ detail: 'internal-error-not-for-display' })
              }
              state = { connected: body.connect }
              return json(state)
            }
            if (req.url === '/read/translate?stream=true') {
              streams.push({ body, res, connected: state.connected, start: performance.now() })
              res.setHeader('Content-Type', 'application/x-ndjson')
              return res.write(frame({ delta: '译文' + streams.length }))
            }
          }
          unexpected.push(req.url)
          res.writeHead(404).end()
        })
      },
    }],
  })
  await vite.listen()
  const origin = 'http://127.0.0.1:' + vite.httpServer.address().port
  browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
  await returningUser(page)
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  page.setDefaultTimeout(9000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const button = name => page.getByRole('button', { name, exact: true })
  const click = name => button(name).click()
  const open = name => page.getByRole('option', { name }).dblclick()
  const tab = name => page.getByRole('tab', { name, exact: true }).click()
  const paper = page.locator('.read-paper:visible')
  const output = paper.locator('.rt-output')
  const header = paper.locator('.read-translation > header')
  const plug = header.locator('.rt-live')
  const status = paper.locator('.read-translation .rt-live-feedback[role=status]')
  const select = async text => {
    await paper.locator('[data-page-number="1"] .textLayer').getByText(text, { exact: true }).evaluate(el => {
      const range = document.createRange()
      range.selectNodeContents(el)
      window.getSelection().removeAllRanges()
      window.getSelection().addRange(range)
    })
    await paper.locator('.rt-input').getByText(text, { exact: true }).waitFor()
  }
  const realtime = pressed => plug.getByRole('button', {
    name: pressed ? '断开实时译文' : '连接实时译文', exact: true, pressed,
  })
  const confirm = async () => { await realtime(false).click(); await click('确认连接') }
  await page.goto(origin)
  await click('Read')
  assert.equal(checks, 0)
  await open('One.pdf')
  await realtime(false).waitFor()
  const ordinaryIcon = await realtime(false).locator('svg').innerHTML()
  assert.ok(ordinaryIcon)
  assert.match(await realtime(false).getAttribute('title'), /连接实时译文.*译文可能整段显示/)
  assert.equal(await paper.locator('.rt-options .rt-live, .rt-mode-options').count(), 0)
  assert.doesNotMatch(await paper.locator('.read-translation').innerText(), /普通模式|实时模式|译文可能整段显示/)
  assert.ok(await status.isHidden())
  await click('翻译引擎')
  assert.ok(await plug.isHidden())
  await click('大语言模型')
  await select('Research on sparse')
  await button('允许并翻译').waitFor()
  await realtime(false).click()
  const dialog = page.getByRole('dialog', { name: '连接实时译文' })
  for (const phrase of ['独立的本机运行时配对', '在本机运行命令', '订阅小译', '本次 YY', '撤销', '替换尚未使用']) {
    assert.ok((await dialog.textContent()).includes(phrase))
  }
  assert.equal(await button('取消').evaluate(el => el === document.activeElement), true)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 800 })
    if (width === 320) {
      await click('展开划词翻译')
      await click('预览译文')
      await realtime(false).click()
      await click('取消')
      await dialog.waitFor({ state: 'hidden' })
      await click('展开面板')
    }
    await realtime(false).click()
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
    assert.ok(await header.evaluate(el => el.scrollWidth <= el.clientWidth))
    assert.ok(await plug.evaluate(el => el.scrollWidth <= el.clientWidth))
    await click('取消')
    await dialog.waitFor({ state: 'hidden' })
  }
  assert.deepEqual(actions, [])
  fail = true
  await confirm()
  await status.filter({ hasText: /连接失败/ }).waitFor()
  assert.ok(!(await page.locator('body').textContent()).includes('internal-error-not-for-display'))
  fail = false
  await confirm()
  await realtime(true).waitFor()
  assert.match(await realtime(true).getAttribute('title'), /实时译文已连接.*断开.*所有论文/)
  if (process.env.YY_TEST_SHOTS) await paper.locator('.read-translation').screenshot({path:'.cache/read-translation-plug.png'})
  assert.notEqual(await realtime(true).locator('svg').innerHTML(), ordinaryIcon)
  assert.ok(await status.isHidden())
  assert.doesNotMatch(await paper.locator('.read-translation').innerText(), /实时译文已连接/)
  assert.equal(streams.length, 0)
  await click('允许并翻译')
  const expectPaint = async text => {
    await output.getByText(text, { exact: true }).waitFor()
    // Leave the upstream reply open through at least one browser paint.
    const visible = await output.evaluate(el => new Promise(resolve => requestAnimationFrame(() =>
      requestAnimationFrame(() => resolve(el.innerText)))))
    assert.equal(visible, text)
    assert.equal(streams[0].res.writableEnded, false)
    paintTimes.push(Math.round(performance.now() - streams[0].start))
  }
  await expectPaint('译文1')
  streams[0].res.write(frame({ delta: '，下一句' }))
  await expectPaint('译文1，下一句')
  streams[0].res.write(frame({ delta: '也可见' }))
  await expectPaint('译文1，下一句也可见')
  assert.ok(await button('复制译文').isDisabled())
  const refreshed = page.waitForResponse('**/api/read/orca/live')
  streams[0].res.end(frame({ text: '译文1，下一句也可见。' }))
  await refreshed
  await output.getByText('译文1，下一句也可见。').waitFor()
  t.diagnostic('模拟流首帧发出后，最终回执前已显示 3 个阶段，耗时 ' + paintTimes.join(' / ') + ' ms')
  await select('attention models.')
  await output.getByText('译文2', { exact: true }).waitFor()
  streams[1].res.write(frame({ delta: '预览' }))
  await output.getByText('译文2预览').waitFor()
  await tab('文献库')
  await open('Two.pdf')
  await realtime(true).waitFor()
  assert.equal(await output.textContent(), '')
  await realtime(true).click()
  await realtime(false).waitFor()
  await tab('One.pdf')
  await realtime(false).waitFor()
  assert.equal(await output.textContent(), '译文2预览')
  streams[1].res.end(frame({ text: '译文2完整' }))
  await output.getByText('译文2完整').waitFor()
  await confirm()
  await realtime(true).waitFor()
  assert.equal(await output.textContent(), '译文2完整')
  await select('A second column')
  await output.getByText('译文3', { exact: true }).waitFor()
  await select('with examples.')
  await output.getByText('译文4', { exact: true }).waitFor()
  streams[2].res.end(frame({ text: '过期的译文' }))
  state = { connected: false, pendingDisconnect: true }
  streams[3].res.end(frame({ text: '当前选段' }))
  await status.filter({ hasText: /已失效.*撤销/ }).waitFor()
  await plug.getByRole('button', { name: '重试撤销', exact: true }).click()
  await realtime(false).waitFor()
  assert.ok(await status.isHidden())
  assert.equal(await output.textContent(), '当前选段')
  await confirm()
  await realtime(true).waitFor()
  await select('attention models.')
  await output.getByText('译文5', { exact: true }).waitFor()
  state = { connected: false }
  streams[4].res.end(frame({ text: '普通模式完整译文' }))
  await status.filter({ hasText: /已失效.*普通模式/ }).waitFor()
  await realtime(false).waitFor()
  assert.equal(await output.textContent(), '普通模式完整译文')
  assert.deepEqual(streams.map(s => s.body.text), [
    'Research on sparse', 'attention models.', 'A second column', 'with examples.', 'attention models.',
  ])
  assert.equal(new Set(streams.map(s => s.body.contextId)).size, 1)
  assert.deepEqual(actions, [true, true, false, true, false, true].map(connect => [{ connect }, '1', 'application/json']))

  // The selected service uses the current connection without asking about modes.
  // Approval to send a passage remains scoped to this paper tab.
  const fresh = async (connected = false) => {
    await page.evaluate(() => sessionStorage.removeItem('yy.read.ordinary.translate'))
    await page.reload()
    await click('Read')
    await open('One.pdf')
    await realtime(connected).waitFor()
    assert.ok(await dialog.isHidden())
  }
  await fresh()
  await select('Research on sparse')
  await button('允许并翻译').waitFor()
  assert.equal(streams.length, 5)
  assert.equal(actions.length, 6)
  await click('允许并翻译')
  await output.getByText('译文6').waitFor()
  assert.ok(await dialog.isHidden())
  assert.equal(streams[5].connected, false)
  assert.equal(streams[5].body.text, 'Research on sparse')
  streams[5].res.end(frame({ text: '首次普通译文' }))
  await output.getByText('首次普通译文').waitFor()
  assert.equal(actions.length, 6)

  // Switch away and explicitly pick 小译 again. Only the plug can open the
  // pairing confirmation. Cancelling it neither pairs nor approves a passage.
  providers.push({ id: 'ollama', name: 'Ollama', kind: 'llm', models: [], configured: false })
  await fresh()
  const service = paper.getByRole('combobox', { name: '翻译服务' })
  await service.selectOption('ollama')
  assert.ok(await plug.isHidden())
  await service.selectOption('orca')
  await realtime(false).waitFor()
  await select('attention models.')
  await button('允许并翻译').waitFor()
  assert.ok(await dialog.isHidden())
  await realtime(false).click()
  await dialog.getByRole('button', { name: '取消' }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(streams.length, 6)
  assert.equal(actions.length, 6)
  assert.ok(await button('允许并翻译').isVisible())

  // A pending manual connection gates the approved translation, without
  // sending the same passage twice or prompting for a second connection.
  let release
  holdConnection = new Promise(resolve => { release = resolve })
  await confirm()
  await plug.getByRole('button', { name: '正在连接实时译文…', disabled: true }).waitFor()
  await click('允许并翻译')
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.ok(await dialog.isHidden())
  assert.equal(streams.length, 6)
  release()
  await output.getByText('译文7').waitFor()
  assert.equal(streams[6].connected, true)
  assert.equal(streams[6].body.text, 'attention models.')
  streams[6].res.end(frame({ text: '首轮实时译文' }))
  await output.getByText('首轮实时译文').waitFor()
  assert.equal(streams.length, 7)
  assert.equal(actions.length, 7)
  await realtime(true).click()
  await realtime(false).waitFor()
  await tab('文献库')
  await open('Two.pdf')
  await select('Research on sparse')
  await click('允许并翻译')
  await output.getByText('译文8').waitFor()
  assert.equal(streams[7].connected, false)
  streams[7].res.end(frame({ text: '沿用普通模式' }))
  await output.getByText('沿用普通模式').waitFor()
  assert.equal(actions.length, 8)

  // Connecting alone never resends a selection. A newly opened paper reuses
  // that connection but still asks for permission to submit its first text.
  await realtime(false).click()
  await dialog.getByText(/设置 → Read/).waitFor()
  assert.equal(actions.length, 8)
  await click('确认连接')
  await realtime(true).waitFor()
  assert.equal(streams.length, 8)
  await fresh(true)
  await select('A second column')
  await button('允许并翻译').waitFor()
  assert.equal(streams.length, 8)
  await click('允许并翻译')
  await output.getByText('译文9').waitFor()
  assert.ok(await dialog.isHidden())
  assert.equal(streams[8].connected, true)
  assert.equal(streams[8].body.text, 'A second column')
  streams[8].res.end(frame({ text: '已复用实时连接' }))
  await output.getByText('已复用实时连接').waitFor()
  assert.equal(actions.length, 9)
  assert.equal(streams.length, 9)
  assert.deepEqual(unexpected, [])
  assert.deepEqual(errors, [])
})
