import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttp } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { createServer, preview } from 'vite'
import { samplePDF } from '../fixtures/sample-pdf.mjs'

const root = resolve(import.meta.dirname, '../..')
const python = join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')

test('Read 真实上传、PDF 文字层、多标签、划词、固定、模型切换、回收站和重新挂载', {
  timeout: 120000, skip: !existsSync(python) && '运行 npm run setup:read 后验收',
}, async t => {
  const data = mkdtempSync(join(tmpdir(), 'yy-read-e2e-'))
  const calls = []
  const continueTranslation = Promise.withResolvers()
  t.after(() => continueTranslation.resolve())
  const upstream = createHttp(async (req, res) => {
    const chunks = []
    for await (const part of req) chunks.push(part)
    const body = JSON.parse(Buffer.concat(chunks))
    const text = body.q ?? JSON.parse(body.messages.at(-1).content.split('\n').at(-1)).passage
    const prefix = body.model ?? 'MT'
    calls.push({ text, prefix })
    if (prefix === 'demo-a' && text === 'with examples.') {
      assert.equal(body.stream, true)
      res.setHeader('Content-Type', 'application/x-ndjson')
      const frame = (content, done = false) => JSON.stringify({
        message: { role: 'assistant', content, thinking: 'private' }, done,
      }) + '\n'
      res.write(frame('<thi') + frame('nk>private</think>demo-a'))
      await continueTranslation.promise
      res.end(frame(' · ' + text) + frame('', true))
      return
    }
    if (text === 'A second column') await delay(600)
    res.setHeader('Content-Type', 'application/json')
    const content = prefix + ' · ' + text
    res.end(JSON.stringify(req.url === '/translate' ? { translatedText: content } : { message: { content } }))
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const url = 'http://127.0.0.1:' + upstream.address().port
  // Never inherit a real provider, model, key or library during a test.
  for (const key of Object.keys(process.env)) if (key.startsWith('YY_READ_')) delete process.env[key]
  process.env.YY_READ_DATA = data
  process.env.YY_READ_PORT = '0'
  process.env.YY_READ_ORCA_DISABLED = '1'
  // Disabling the active reader selects Write. Keep that service isolated too.
  process.env.YY_WRITE_DATA = join(data, 'write')
  process.env.YY_WRITE_PORT = '0'
  process.env.YY_WRITE_ORCA_DISABLED = '1'
  writeFileSync(join(data, 'translation.env'), [
    'YY_READ_LIBRE_URL=' + url, 'YY_READ_OLLAMA_URL=' + url, 'YY_READ_OLLAMA_MODELS=demo-a,demo-b',
  ].join('\n'))
  let server, browser, page
  t.after(async () => {
    await browser?.close()
    await server?.close()
    upstream.closeAllConnections()
    upstream.close()
    rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  const listen = { host: '127.0.0.1', port: 0, strictPort: false, hmr: false }
  if (process.env.YY_TEST_PREVIEW) server = await preview({ preview: listen })
  else {
    server = await createServer({ server: listen, cacheDir: join(data, 'vite'), logLevel: 'error' })
    await server.listen()
  }
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  page = await browser.newPage({ viewport: { width: 1440, height: 920 }, permissions: ['clipboard-read', 'clipboard-write'] })
  await returningUser(page)
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('response', response => {
    if (response.status() >= 500) errors.push(response.status() + ' ' + new URL(response.url()).pathname)
  })
  page.on('console', msg => { if (msg.type() === 'error') t.diagnostic(msg.text().slice(0, 180)) })
  await page.route('**/api/orca/status*', route => route.fulfill({ json: { available: false } }))
  await page.route('**/api/note/read-notes/*', route => route.fulfill({ json: { items: [] } }))
  // Hold Orca discovery open. Local engines and models must work before it finishes.
  const probe = Promise.withResolvers()
  t.after(() => probe.resolve())
  let snapshots = 0
  let probes = 0
  await page.route('**/api/read/providers?cached=true', route => {
    snapshots++
    return route.continue()
  })
  await page.route('**/api/read/providers', async route => {
    probes++
    await probe.promise
    await route.continue()
  })
  const discovery = page.waitForRequest('**/api/read/providers')
  await page.clock.install()
  await page.goto(origin)
  await discovery
  assert.equal(snapshots, 1)
  assert.equal(await page.locator('.read-workspace').count(), 0)
  const role = (type, name) => page.getByRole(type, { name, exact: true })
  const click = name => role('button', name).click()
  const tab = name => role('tab', name)
  const row = name => role('option', name)
  const active = page.locator('.read-paper:visible')
  const output = active.locator('.rt-output')
  const input = active.locator('.rt-input')
  const pdf = page.locator('.yy-pdf-page[data-page-number="1"]:visible .textLayer')
  const shot = async name => {
    if (process.env.YY_TEST_SHOTS) await page.screenshot({ path: join(root, '.cache/read-' + name + '.png') })
  }

  const a = 'Sparse Attention.pdf'
  const b = 'Memory.pdf'
  const selection = async (start, end = start) => {
    await pdf.getByText(start, { exact: true }).waitFor()
    await pdf.evaluate((node, [start, end]) => {
      const find = str => Array.from(node.querySelectorAll('span')).find(s => s.textContent === str)
      const range = document.createRange()
      range.setStartBefore(find(start))
      range.setEndAfter(find(end))
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
    }, [start, end])
  }
  await click('Read')
  await tab('文献库').waitFor()
  await click('新建文件夹')
  await page.getByLabel('文件夹名称').fill('YY Agent')
  await click('创建')
  await row('YY Agent').dblclick()
  await page.locator('.rl-library input[type=file]').setInputFiles([
    { name: a, mimeType: 'application/pdf', buffer: samplePDF('Sparse Attention') },
    { name: b, mimeType: 'application/pdf', buffer: samplePDF('Agent Memory') },
  ])
  await row(b).click()
  await row(a).click()
  await page.locator('.rl-details').getByText('Sparse Attention', { exact: true }).waitFor()
  await page.locator('.rl-details canvas').waitFor()
  assert.equal(await page.getByRole('tab').count(), 1)
  await shot('library')
  await row(a).dblclick()
  // Freeze browser time to check the billing boundary without relying on test runner timing.
  const firstLine = pdf.getByText('Research on sparse', { exact: true })
  await firstLine.waitFor()
  await active.locator('option[value=libretranslate]').waitFor({ state: 'attached' })
  assert.equal(await role('combobox', '翻译服务').inputValue(), 'libretranslate')
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 2000))
  await firstLine.dblclick()
  assert.ok(await page.evaluate(() => !!window.getSelection()?.toString().trim()))
  await page.clock.runFor(249)
  assert.equal(await input.textContent(), '')
  await page.evaluate(() => window.getSelection().removeAllRanges())
  await page.clock.runFor(600)
  assert.equal(await input.textContent(), '')
  // Leave and return before the delay expires without using a pointer to clear the selection.
  await selection('A second column')
  await page.clock.runFor(200)
  await tab('文献库').press('Enter')
  await tab(a).press('Enter')
  await page.clock.runFor(600)
  assert.equal(await input.textContent(), '')
  await selection('with examples.')
  await page.clock.runFor(150)
  await selection('Research on sparse', 'attention models.')
  await page.clock.runFor(249)
  assert.equal(await input.textContent(), '')
  assert.equal(calls.length, 0)
  await page.clock.runFor(1)
  assert.equal(await input.textContent(), 'Research on sparse attention models.')
  await page.clock.resume()
  await output.getByText('MT · Research on sparse attention models.', { exact: true }).waitFor()
  assert.equal(calls.length, 1)
  await click('复制原文')
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'Research on sparse attention models.')
  await click('放大译文字号')
  assert.equal(await output.evaluate(e => getComputedStyle(e).fontSize), '19px')
  const divider = active.getByRole('separator')
  const box = await divider.boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + 6)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2, box.y + 45, { steps: 3 })
  await page.mouse.up()
  assert.ok(Number(await divider.getAttribute('aria-valuenow')) > 50)
  await click('固定译文')
  await selection('with examples.')
  await delay(400)
  assert.equal(calls.length, 1)
  assert.equal(await input.textContent(), 'Research on sparse attention models.')
  await click('目录')
  await click('Appendix')
  await click('添加书签')
  await role('button', '移除书签').waitFor()
  await click('放大')
  const zoom = await active.locator('[data-action="fit"]').textContent()
  await tab('文献库').click()
  await row(b).click({ button: 'right' })
  await role('menuitem', '打开').click()
  await selection('A second column')
  await page.waitForRequest(req => req.url().endsWith('/api/read/translate'))
  await selection('with examples.')
  await output.getByText('MT · with examples.', { exact: true }).waitFor()
  await delay(700)
  assert.equal(await output.textContent(), 'MT · with examples.')
  await click('大语言模型')
  await active.locator('.rt-output[data-streaming]').waitFor()
  assert.equal(await output.textContent(), 'demo-a')
  assert.ok(await role('button', '复制译文').isDisabled())
  continueTranslation.resolve()
  await output.getByText('demo-a · with examples.', { exact: true }).waitFor()
  assert.ok(await role('button', '复制译文').isEnabled())
  await role('combobox', '翻译模型').selectOption('demo-b')
  await output.getByText('demo-b · with examples.', { exact: true }).waitFor()
  await click('复制译文')
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'demo-b · with examples.')
  await shot('paper')
  await click('Agent')
  await click('Read')
  assert.equal(await output.textContent(), 'demo-b · with examples.')
  assert.equal(snapshots, 1)
  assert.equal(probes, 1)
  await tab(a).click()
  assert.equal(await active.locator('.yy-pdf-toolbar input').inputValue(), '4')
  assert.equal(await active.locator('[data-action="fit"]').textContent(), zoom)
  assert.equal(await input.textContent(), 'Research on sparse attention models.')
  await click('取消固定')
  await click('收起划词翻译')
  await click('展开划词翻译')
  await tab('文献库').click()
  await row(a).press('Enter')
  assert.equal(await page.getByRole('tab').count(), 3)
  await tab(a).press('Delete')
  assert.equal(await tab(b).getAttribute('aria-selected'), 'true')
  await click('打开文献')
  await page.locator('.read-chooser button').filter({ hasText: a }).click()
  assert.equal(await role('combobox', '翻译服务').inputValue(), 'ollama')
  assert.equal(await role('combobox', '翻译模型').inputValue(), 'demo-b')
  assert.equal(await input.textContent(), '')
  assert.equal(await output.textContent(), '')
  assert.equal(snapshots, 1)
  assert.equal(probes, 1)
  const detected = page.waitForResponse('**/api/read/providers')
  probe.resolve()
  await detected
  await click('目录')
  await click('书签')
  await click('第 4 页')
  assert.equal(await active.locator('.yy-pdf-toolbar input').inputValue(), '4')
  await click('文内搜索')
  await active.locator('.yy-pdf-search input').fill('sparse attention')
  await active.locator('.yy-pdf-search [role=status]').filter({ hasText: /11/ }).waitFor()
  await click('下一处')
  await active.locator('.yy-pdf-match').waitFor({ state: 'attached' })
  await click('关闭查找')
  await tab('文献库').click()
  await row(a).click()
  await click('打开 PDF')
  assert.equal(await page.getByRole('tab').count(), 3)
  await tab('文献库').click()
  await row(a).click()
  await click('删除')
  await click('移入回收站')
  await tab(a).waitFor({ state: 'detached' })
  await click('回收站')
  await row(a).click()
  await click('恢复')
  await role('button', '打开 PDF').waitFor()
  assert.equal(await row(a).getAttribute('aria-selected'), 'true')
  await click('回收站')
  await page.getByText('回收站为空', { exact: true }).waitFor()
  await click('全部文献')
  await row('YY Agent').dblclick()
  await row(a).waitFor()
  await click('新建文件夹')
  await page.getByLabel('文件夹名称').fill('研究材料')
  await click('创建')
  await row('研究材料').waitFor()
  await row(b).click({ button: 'right' })
  await role('menuitem', '重命名').click()
  await page.getByLabel('新名称').fill('Agent Memory.pdf')
  await click('保存')
  const renamed = 'Agent Memory.pdf'
  await tab(renamed).waitFor()
  await row(renamed).click({ button: 'right' })
  await role('menuitem', '移动到').click()
  const destination = page.getByLabel('目标文件夹')
  await destination.selectOption(await destination.locator('option').filter({ hasText: '研究材料' }).getAttribute('value'))
  await click('移动')
  await row(renamed).waitFor({ state: 'detached' })
  await page.getByPlaceholder('搜索文献', { exact: true }).fill('Memory')
  await row(renamed).click()
  await click('网格视图')
  assert.equal(await row(renamed).getAttribute('aria-selected'), 'true')
  await click('列表视图')
  await click('收藏')
  await role('button', '取消收藏').waitFor()
  await click('已收藏')
  await row(renamed).waitFor()
  await click('最近阅读')
  await row(renamed).waitFor()
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 720 })
    await page.emulateMedia({ colorScheme: width < 1024 ? 'dark' : 'light' })
    await tab(renamed).click()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    if (width === 320) {
      await pdf.getByText('with examples.').waitFor()
      await shot('narrow')
      await click('展开划词翻译')
      await click('收起划词翻译')
      const before = calls.length
      await selection('Research on sparse')
      await delay(400)
      assert.equal(calls.length, before)
    }
    await tab('文献库').click()
  }
  await click('插件管理')
  const service = role('region', 'Read 后台服务')
  const checkWorker = async () => {
    await service.getByText('运行中', { exact: true }).waitFor()
    const address = await service.locator('code').textContent()
    assert.match(address, /^127\.0\.0\.1:\d+$/)
    assert.notEqual('http://' + address, origin)
    const status = await (await fetch(origin + '/api/yy/services/read')).json()
    assert.equal(address, status.address)
    // The host still holds the token. The displayed listener rejects direct access.
    assert.equal((await fetch('http://' + address + '/api/read/items')).status, 403)
  }
  await checkWorker()
  await role('switch', 'Read').click()
  await page.locator('.read-workspace').waitFor({ state: 'detached' })
  await service.getByText('已停止', { exact: true }).waitFor()
  assert.equal(await service.locator('code').textContent(), '—')
  // A configured remote service still requires consent per paper. No network call is allowed.
  await page.route('**/api/read/providers*', route => route.fulfill({ json: [
    { id: 'deepl', name: 'DeepL', configured: true, kind: 'engine', local: false, models: [] },
  ] }))
  await role('switch', 'Read').click()
  await checkWorker()
  await click('关闭插件管理')
  let remote = 0
  await page.route('**/api/read/translate', route => {
    remote++
    if (remote === 1) return route.fulfill({ status: 429, json: { detail: '请求过于频繁' } })
    return route.fulfill({ json: { text: '测试返回' } })
  })
  await click('Read')
  await row('YY Agent').dblclick()
  await row(a).waitFor()
  assert.equal(await page.getByRole('tab').count(), 1)
  await row(a).dblclick()
  await selection('Research on sparse')
  await role('button', '允许并翻译').waitFor()
  assert.equal(remote, 0)
  await click('允许并翻译')
  await active.getByText('请求过于频繁').waitFor()
  assert.equal(await input.textContent(), 'Research on sparse')
  assert.equal(remote, 1)
  await click('重试')
  await output.getByText('测试返回').waitFor()
  assert.equal(remote, 2)

  // The page and the PDF worker each need their own compatibility build.
  // Run after the standard workflow so neither case masks failures in the other.
  await page.addInitScript(() => {
    delete Map.prototype.getOrInsertComputed
    delete WeakMap.prototype.getOrInsertComputed
  })
  let compatibilityWorkers = 0
  await page.route('**/pdf.worker*.mjs*', async route => {
    if (new URL(route.request().url()).searchParams.has('url')) return route.continue()
    const response = await route.fetch()
    compatibilityWorkers++
    await route.fulfill({
      response,
      body: 'delete Map.prototype.getOrInsertComputed; delete Uint8Array.prototype.toHex;\n' + await response.text(),
    })
  })
  await page.reload()
  await click('Read')
  await row('YY Agent').dblclick()
  await row(a).click()
  await page.locator('.rl-details canvas').waitFor()
  await row(a).dblclick()
  await pdf.getByText('Research on sparse', { exact: true }).waitFor()
  assert.ok(compatibilityWorkers > 0, '必须覆盖实际加载的 PDF.js Worker')
  assert.deepEqual(errors, [])
})
