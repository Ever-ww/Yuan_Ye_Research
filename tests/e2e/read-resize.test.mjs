import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer, preview } from 'vite'
import { samplePDF } from '../fixtures/sample-pdf.mjs'

test('小释气泡四边和角落拖动缩放、回到默认尺寸、窄屏限制及重开保持', {
  timeout: 75000,
}, async t => {
  const data = mkdtempSync(join(tmpdir(), 'yy-read-sizing-'))
  let server, browser
  t.after(async () => {
    await browser?.close()
    await server?.close()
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 }, serviceWorkers: 'block' })
  await returningUser(page)
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))

  const pdf = samplePDF()
  const item = { id: 'sample', name: 'Notes.pdf', kind: 'pdf', parentId: null, bookmarks: [],
    size: pdf.length, pages: 12, modified: new Date().toISOString(), deleted: false }
  const groups = [1, 2].map(number => ({
    id: String(number).padStart(32, '0'), text: 'Research on sparse', color: 'yellow', highlighted: false,
    rects: [{ page: number, x: 52 / 612, y: 139 / 792, w: 160 / 612, h: 18 / 792 }],
    answers: [{ id: '1', question: '什么是稀疏注意力？', answer: '只计算部分相关词之间的注意力。\n\n'.repeat(30) }],
  }))
  await page.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url()), path = url.pathname
    const json = body => route.fulfill({ json: body })
    if (url.origin === origin && path === '/api/read/items/sample' && request.method() === 'PATCH') return json(item)
    if (url.origin === origin && request.method() === 'GET') {
      if (!path.startsWith('/api/')) return route.continue()
      if (path === '/api/orca/status') return json({ available: false })
      if (path === '/api/read/providers') return json([{ id: 'google', name: 'Google 翻译', models: [], kind: 'engine' }])
      if (path === '/api/read/xiaoshi') return json({ state: 'ready', model: 'demo', revision: 'r1', hint: '', paperContext: true })
      if (path === '/api/read/xiaoshi/live') return json({ connected: true })
      if (path === '/api/read/items') return json([item])
      if (path === '/api/read/auto-summary') return json({ enabled: false, available: false, changed: false })
      if (path === '/api/read/items/sample/pdf') return route.fulfill({ contentType: 'application/pdf', body: pdf })
      if (path === '/api/read/items/sample/annotations') return json(groups)
      if (path === '/api/note/read-notes/sample') return json({items:[]})
    }
    errors.push(path)
    return route.abort()
  })

  const button = name => page.getByRole('button', { name, exact: true })
  const bubble = page.getByRole('dialog', { name: '问一问小释' })
  const pin = page.locator('.rq-pin:visible')
  const scroller = page.locator('.yy-pdf-scroller')
  const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const box = async () => { await paint(); return bubble.boundingBox() }
  const check = async () => {
    const b = await box(), view = await scroller.boundingBox()
    assert.ok(b.x >= view.x && b.y >= view.y && b.x + b.width <= view.x + view.width && b.y + b.height <= view.y + view.height)
    assert.ok(await bubble.locator('header').evaluate(el => el.scrollWidth <= el.clientWidth), 'header must fit')
    assert.ok(await bubble.locator('.rq-scroll').evaluate(el => el.scrollHeight > el.clientHeight), 'answer must scroll')
    return b
  }
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) <= 2, actual + ' expected ' + expected)
  const drag = async (edge, dx, dy) => {
    const grip = bubble.locator('[data-resize=' + edge + ']')
    const g = await grip.boundingBox()
    const x = g.x + g.width / 2, y = g.y + g.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx, y + dy, { steps: 6 })
    await page.mouse.up()
    await paint()
    assert.equal(await bubble.getAttribute('data-resizing'), null)
    return check()
  }
  const checkMenu = async () => {
    await button('删除问答').click()
    await button('删除本条问答').click()
    const prompt = page.getByRole('alertdialog', { name: '确认删除问答' })
    const confirm = await prompt.boundingBox(), current = await box()
    if (process.env.YY_TEST_SHOTS) await page.screenshot({ path: '.cache/read-resize-confirm-' + current.width + '.png' })
    assert.ok(confirm.x >= current.x && confirm.x + confirm.width <= current.x + current.width, 'confirmation fits inside bubble')
    await prompt.getByRole('button', { name: '取消' }).click()
    await prompt.waitFor({ state: 'hidden' })
  }
  await page.goto(origin)
  await button('Read').click()
  await page.getByRole('option', { name: item.name, exact: true }).dblclick()
  await page.locator('.yy-pdf-page[data-page-number="1"] .textLayer').waitFor()
  await pin.click()
  await bubble.locator('.rq-answer p').first().waitFor()
  const first = await check()
  near(first.width, 510)
  const answerHeight = (await bubble.locator('.rq-scroll').boundingBox()).height
  const expanded = await drag('se', 116, 36)
  near(expanded.width, first.width + 116)
  near(expanded.height, first.height + 36)
  near(expanded.x, first.x)
  near(expanded.y, first.y)
  near((await bubble.locator('.rq-scroll').boundingBox()).height, answerHeight + 36)
  if (process.env.YY_TEST_SHOTS) await page.screenshot({ path: '.cache/read-resize.png' })
  const smaller = await drag('nw', 70, 108)
  near(smaller.width, expanded.width - 70)
  near(smaller.x, expanded.x + 70)
  near(smaller.height, expanded.height - 108)
  const taller = await drag('s', 0, 50)
  near(taller.height, smaller.height + 50)
  near(taller.width, smaller.width)
  const narrow = await drag('w', 370, 0)
  near(narrow.width, 320)
  const compact = await drag('s', 0, -380)
  near(compact.height, 228)
  await checkMenu()
  const wider = await drag('e', 185, 0)
  near(wider.height, 228)
  const custom = await drag('s', 0, 190)
  near(custom.width, 505)
  await bubble.getByRole('button', { name: '放大', exact: true }).click()
  assert.ok((await box()).width > custom.width)
  await button('还原').click()
  const restored = await check()
  near(restored.width, custom.width)
  near(restored.height, custom.height)
  near(restored.x, custom.x)
  near(restored.y, custom.y)
  await button('收起').click()
  await pin.click()
  const reopened = await check()
  near(reopened.width, custom.width)
  near(reopened.height, custom.height)
  await scroller.evaluate(el => { el.scrollTop += 80 })
  const moved = await check()
  near(moved.y, reopened.y - 80)
  await scroller.evaluate(el => { el.scrollTop = 0 })
  await page.setViewportSize({ width: 320, height: 580 })
  await check()
  await checkMenu()
  if (process.env.YY_TEST_SHOTS) await page.screenshot({ path: '.cache/read-resize-320.png' })
  await page.setViewportSize({ width: 1440, height: 920 })
  await paint()
  near((await check()).width, custom.width)
  await bubble.locator('[data-resize=e]').dblclick()
  const reset = await check()
  near(reset.width, first.width)
  near(reset.height, first.height)

  // An answer above the passage must grow upwards without covering the line.
  await button('收起').click()
  await scroller.evaluate(el => {
    const sheet = el.querySelector('.yy-pdf-page[data-page-number="2"]')
    el.scrollTop = sheet.offsetTop + sheet.clientHeight * .18 - el.clientHeight * .8
  })
  await page.locator('.yy-pdf-page[data-page-number="2"] .textLayer').waitFor()
  await paint()
  await pin.click()
  await bubble.locator('.rq-answer p').first().waitFor()
  const above = await check()
  assert.equal(await bubble.getAttribute('data-side'), 'top')
  const grew = await drag('n', 0, -44)
  near(grew.y, above.y - 44)
  near(grew.y + grew.height, above.y + above.height)
  const limit = await drag('ne', 540, -100)
  assert.ok(limit.width > grew.width)
  near(limit.y + limit.height, above.y + above.height)
  assert.deepEqual(errors, [])
})
