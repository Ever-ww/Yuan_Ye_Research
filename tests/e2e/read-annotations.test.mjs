import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer, preview } from 'vite'
import { samplePDF } from '../fixtures/sample-pdf.mjs'

const python = resolve(import.meta.dirname, '../../.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')

test('Read 选段工具、复制、跨行高亮、缩放定位和重开恢复，在没有小释或翻译栏时仍可用', {
  timeout: 90000, skip: !existsSync(python) && '运行 npm run setup:read 后验收',
}, async t => {
  const data = mkdtempSync(join(tmpdir(), 'yy-read-annotations-'))
  let server, browser
  t.after(async () => {
    await browser?.close()
    await server?.close()
    rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  for (const key of Object.keys(process.env)) if (key.startsWith('YY_READ_')) delete process.env[key]
  process.env.YY_READ_DATA = data
  process.env.YY_READ_PORT = '0'
  process.env.YY_READ_ORCA_DISABLED = '1'
  const listen = { host: '127.0.0.1', port: 0, strictPort: false, hmr: false }
  if (process.env.YY_TEST_PREVIEW) server = await preview({ preview: listen })
  else {
    server = await createServer({ server: listen, cacheDir: join(data, 'vite'), logLevel: 'error' })
    await server.listen()
  }
  browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } })
  await returningUser(page)
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('response', res => {
    if (res.status() >= 400) t.diagnostic(res.status() + ' ' + new URL(res.url()).pathname)
  })
  page.on('console', msg => { if (msg.type() === 'error') t.diagnostic(msg.text().slice(0, 180)) })
  await page.addInitScript(() => {
    window.copies = []
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => window.copies.push(text) } })
  })
  let status = { state: 'ready', agent: 'codex', model: 'demo', revision: 'r1', hint: '' }
  await page.route('**/api/orca/status*', route => route.fulfill({ json: { available: false } }))
  await page.route('**/api/note/read-notes/*', route => route.fulfill({ json: { items: [] } }))
  await page.route('http://127.0.0.1:6768/**', route => {
    errors.push('划词创建不应打开 Orca 工作台')
    return route.abort()
  })
  await page.route('**/api/read/xiaoshi**', route => {
    const request = route.request()
    if (request.method() === 'GET') {
      if (request.url().endsWith('/options')) return route.fulfill({ json: {
        defaultAgent: 'codex', agents: [{ id: 'codex', permissions: ['ask'], models: [] }], pendingDisconnect: false,
      } })
      const live = new URL(request.url()).pathname.endsWith('/live')
      return route.fulfill({ json: live ? { connected: false } : status })
    }
    errors.push('意外修改小释连接')
    return route.abort()
  })
  await page.route('**/annotations/ask', route => {
    errors.push('选段操作不应自动发送提问')
    return route.abort()
  })

  const paper = 'Sample.pdf'
  const passage = 'Research on sparse attention models.'
  const role = (type, name) => page.getByRole(type, { name, exact: true })
  const button = name => role('button', name)
  const row = role('option', paper)
  const sheet = page.locator('.yy-pdf-page[data-page-number="1"]:visible')
  const pdf = sheet.locator('.textLayer')
  const first = pdf.getByText('Research on sparse', { exact: true })
  const marks = sheet.locator('.yy-pdf-highlight i')
  const original = page.locator('.read-paper:visible .rt-input')
  const selectLines = async () => {
    await first.waitFor()
    await pdf.evaluate(layer => {
      const spans = [...layer.querySelectorAll('span')]
      const range = document.createRange()
      range.setStartBefore(spans.find(s => s.textContent === 'Research on sparse'))
      range.setEndAfter(spans.find(s => s.textContent === 'attention models.'))
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
    })
  }
  const assertAligned = async () => {
    await first.waitFor()
    await marks.nth(1).waitFor()
    const line = await first.boundingBox()
    const mark = await marks.first().boundingBox()
    assert.ok(Math.abs(mark.x - line.x) < 3 && Math.abs(mark.y - line.y) < 3)
    assert.ok(Math.abs(mark.width - line.width) < 3)
    return mark.width
  }
  const copy = async () => {
    const previous = await page.evaluate(() => window.copies.length)
    await button('复制').click()
    await button('已复制').waitFor()
    assert.deepEqual(await page.evaluate(n => window.copies.slice(n), previous), [passage])
  }
  const reopen = async () => {
    await page.reload()
    await button('Read').click()
    await row.dblclick()
    await first.waitFor()
  }
  await page.clock.install()
  await page.goto('http://127.0.0.1:' + server.httpServer.address().port)
  await button('Read').click()
  await button('上传文件').click({ trial: true })
  await page.locator('.rl-library input[type=file]').setInputFiles({
    name: paper, mimeType: 'application/pdf', buffer: samplePDF(),
  })
  await row.dblclick()
  await first.waitFor()

  // A selection that disappears before the shared 250 ms cutoff does nothing.
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 2000))
  await selectLines()
  await page.clock.runFor(249)
  assert.ok(await button('高亮').isHidden())
  await page.evaluate(() => window.getSelection().removeAllRanges())
  await page.clock.runFor(300)
  assert.ok(await button('高亮').isHidden())
  await selectLines()
  await page.clock.runFor(250)
  await button('问一问小释').waitFor()
  assert.ok(await button('创建小释').isHidden())
  assert.ok(await button('高亮').isVisible())
  const selection = await sheet.locator('.yy-pdf-selection i').last().boundingBox()
  const toolbar = await role('toolbar', '选段工具').boundingBox()
  assert.ok(toolbar.y >= selection.y + selection.height && toolbar.y - selection.y - selection.height < 40)
  assert.equal(await original.textContent(), passage)
  await page.clock.resume()
  await copy()
  // Cancelling a native selection via the keyboard or touch handles also
  // dismisses a fully displayed toolbar, even without a new pointerdown.
  const tools = role('toolbar', '选段工具')
  await page.evaluate(() => window.getSelection().removeAllRanges())
  await tools.waitFor({ state: 'hidden' })
  assert.equal(await sheet.locator('.yy-pdf-selection').count(), 0)
  await selectLines()
  await button('高亮').click()
  const width = await assertAligned()
  const color = await marks.first().evaluate(el => getComputedStyle(el).backgroundColor)
  const [r, g, b] = color.match(/\d+/g).map(Number)
  assert.ok(r > 200 && g > 160 && b < 150, color)
  await sheet.click({ position: { x: 20, y: 30 } })
  await button('取消高亮').waitFor({ state: 'hidden' })
  await assertAligned()
  await first.click()
  await button('取消高亮').waitFor()
  await page.evaluate(() => window.getSelection().removeAllRanges())
  await page.clock.runFor(50)
  assert.ok(await button('取消高亮').isVisible())

  // Selecting text in the translation sidebar cannot open a PDF toolbar.
  await original.dblclick()
  await button('取消高亮').waitFor({ state: 'hidden' })
  await page.clock.fastForward(500)
  assert.ok(await button('问一问小释').isHidden())
  assert.equal(await original.textContent(), passage)
  await button('放大').click()
  assert.ok(await assertAligned() > width)
  await role('tab', paper).press('Delete')
  await row.dblclick()
  await assertAligned()

  status = { state: 'missing', agent: '', model: '', revision: '', hint: '' }
  await reopen()
  await assertAligned()
  await first.click()
  await button('创建小释').waitFor()
  assert.ok(await button('问一问小释').isHidden())
  await button('创建小释').hover()
  await page.getByText('创建后，可针对选中的原文提问、追问。', { exact: true }).waitFor()
  await copy()
  await button('取消高亮').click()
  await marks.first().waitFor({ state: 'detached' })

  // A1: change an existing color, remember it and restore it from the library.
  await selectLines()
  await button('高亮颜色').click()
  await button('高亮为蓝色').click()
  await sheet.locator('.yy-pdf-highlight[data-color=blue] i').first().waitFor()
  await reopen()
  await assertAligned()
  assert.ok(await sheet.locator('.yy-pdf-highlight[data-color=blue] i').first().isVisible())
  await first.click()
  await button('高亮颜色').click()
  await button('高亮为绿色').click()
  await sheet.locator('.yy-pdf-highlight[data-color=green] i').first().waitFor()
  await button('下一页').click()
  const secondPage = page.locator('.yy-pdf-page[data-page-number="2"]')
  await secondPage.locator('.textLayer').getByText('A second column', { exact: true }).evaluate(el => {
    const range = document.createRange()
    range.selectNodeContents(el)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
  })
  await button('高亮').click()
  await secondPage.locator('.yy-pdf-highlight[data-color=green] i').first().waitFor()
  await secondPage.locator('.textLayer').getByText('A second column', { exact: true }).click()
  await button('高亮颜色').click()
  await button('高亮为粉色').click()
  await secondPage.locator('.yy-pdf-highlight[data-color=pink] i').first().waitFor()

  // A2: both entries, filtering, text search, editing and navigation by exact anchor.
  const panel = page.locator('.yy-pdf-highlights:visible')
  const entries = panel.locator('li')
  const search = role('searchbox', '搜索高亮原文')
  await button('高亮管理').click()
  await panel.getByText('2 处高亮', { exact: true }).waitFor()
  assert.deepEqual(await entries.locator('.rh-passage').allTextContents(), [passage, 'A second column'])
  if (process.env.YY_TEST_SHOTS) await page.screenshot({ path: '.cache/read-highlights.png' })
  await button('筛选绿色').click()
  assert.equal(await entries.count(), 1)
  await search.fill('second')
  assert.equal(await entries.count(), 0)
  await button('全部颜色').click()
  assert.equal(await entries.count(), 1)
  await button('复制高亮原文').click()
  assert.equal(await page.evaluate(() => window.copies.at(-1)), 'A second column')
  await search.fill('SPARSE')
  await button('更改高亮颜色，当前为绿色').click()
  await button('改为紫色').click()
  await panel.locator('li[data-color=purple]').waitFor()
  await entries.locator('.rh-passage').click()
  await panel.waitFor({ state: 'hidden' })
  await sheet.locator('.yy-pdf-highlight[data-color=purple][data-located] i').first().waitFor()
  await button('目录').click()
  await button('高亮列表').click()
  await search.fill('')
  await panel.locator('li[data-color=purple]').getByRole('button', { name: '移除此处高亮' }).click()
  await marks.first().waitFor({ state: 'detached' })
  await button('移除此处高亮').click()
  await entries.first().waitFor({ state: 'detached' })
  await button('关闭目录').click()

  status = { ...status, state: 'unavailable', hint: '请先启动本机 Orca。' }
  await reopen()
  const oldLayer = await pdf.elementHandle()
  await button('收起划词翻译').click()
  await button('展开划词翻译').waitFor()
  // Fit-to-width replaces the desktop text layer when the sidebar closes.
  await page.waitForFunction(el => !el.isConnected, oldLayer)
  await selectLines()
  await button('高亮').waitFor()
  await button('重新检测小释').hover()
  await role('tooltip', status.hint).waitFor()
  assert.ok(await button('创建小释').isHidden())
  await copy()
  await button('高亮').click()
  await assertAligned()
  await button('展开划词翻译').click()
  assert.equal(await original.textContent(), '')

  // A fresh phone tab automatically shows the translation, while the text,
  // toolbar and prompt remain reachable. Opening the full panel is optional.
  status = { state: 'ready', agent: 'codex', model: 'demo', revision: 'r1', hint: '' }
  let calls = 0
  await page.route('**/api/read/providers*', route => route.fulfill({ json: [
    { id: 'google', name: 'Google 翻译', configured: true, kind: 'engine', local: false, models: [] },
  ] }))
  await page.route('**/api/read/translate', route => {
    calls++
    return route.fulfill({ json: { text: '稀疏注意力模型研究' } })
  })
  const translation = page.locator('.read-paper:visible .read-translation')
  const field = role('textbox', '向小释提问')
  const ensureVisible = async control => {
    assert.ok(await control.evaluate(el => {
      const r = el.getBoundingClientRect()
      return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
        el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
    }), 'screen control must stay on top and inside the viewport')
  }
  for (const width of [320, 390, 760]) {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 760 })
    await reopen()
    await button('展开划词翻译').waitFor()
    await selectLines()
    await button('问一问小释').waitFor()
    await translation.waitFor()
    assert.equal(await original.textContent(), passage)
    await button('允许并翻译').waitFor()
    assert.equal(calls, 0)
    for (const name of ['问一问小释', '复制', '取消高亮', '展开面板', '允许并翻译']) await ensureVisible(button(name))
    const preview = await translation.boundingBox()
    const toolRect = await tools.boundingBox()
    assert.ok(toolRect.y + toolRect.height <= preview.y)
    assert.ok(await translation.evaluate(el => el.clientWidth >= el.scrollWidth))
    await ensureVisible(button('高亮颜色'))
    await button('高亮颜色').click()
    await ensureVisible(button('高亮为黄色'))
    await ensureVisible(button('高亮为橙色'))
    if (process.env.YY_TEST_SHOTS) await page.screenshot({ path: '.cache/read-palette-' + width + '.png' })
    await button('高亮颜色').click()
    await button('问一问小释').click()
    if (width === 320) await button('使用普通模式').click()
    await field.waitFor()
    assert.ok(await button('使用普通模式').isHidden())
    await field.fill('请解释第二行')
    await page.evaluate(() => window.getSelection().removeAllRanges())
    await ensureVisible(field)
    await ensureVisible(button('发送问题'))
    await field.press('Escape')
    await field.waitFor({ state: 'hidden' })
    assert.equal(await page.evaluate(() => sessionStorage.getItem('yy.read.ordinary.ask')), '1',
      '选择普通模式后立即收起气泡，也应在重新打开论文时保留选择')
    await button('高亮管理').click()
    await ensureVisible(button('筛选橙色'))
    await ensureVisible(button('关闭目录'))
    await ensureVisible(entries.locator('.rh-passage'))
    if (process.env.YY_TEST_SHOTS) await page.screenshot({ path: '.cache/read-panel-' + width + '.png' })
    await button('关闭目录').click()
    if (width === 760) {
      await button('允许并翻译').click()
      await translation.getByText('稀疏注意力模型研究').waitFor()
      assert.equal(calls, 1)
    }
    await button('展开面板').click()
    await button('翻译引擎').waitFor()
    await button('预览译文').click()
    await button('展开面板').waitFor()
    await button('收起划词翻译').click()
    await button('展开划词翻译').waitFor()
    await selectLines()
    await button('取消高亮').waitFor()
    assert.ok(await translation.isHidden())
  }
  status = { ...status, state: 'missing', revision: '' }
  await reopen()
  await selectLines()
  await button('创建小释').click()
  const creation = role('dialog', '创建小释')
  await creation.getByRole('button', { name: '创建', exact: true }).click({ trial: true })
  assert.equal(await creation.locator('iframe').count(), 0)
  await page.evaluate(() => window.getSelection().removeAllRanges())
  await creation.getByLabel('Bot 身份').fill('请解释原文')
  await button('返回 Read').click()
  await creation.waitFor({ state: 'detached' })
  await ensureVisible(button('创建小释'))
  assert.ok(await sheet.locator('.yy-pdf-selection i').first().isVisible())
  await button('创建小释').click()
  await creation.getByRole('button', { name: '创建', exact: true }).click({ trial: true })
  status = { ...status, state: 'ready', revision: 'new' }
  await creation.getByRole('button', { name: '重新检测' }).click()
  await creation.waitFor({ state: 'detached' })
  await field.waitFor()
  await ensureVisible(field)
  assert.ok(await sheet.locator('.yy-pdf-selection i').first().isVisible())
  assert.equal(await original.textContent(), passage)
  assert.equal(calls, 1)
  assert.deepEqual(errors, [])
})
