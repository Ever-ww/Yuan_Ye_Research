import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer, preview } from 'vite'
import { samplePDF } from '../fixtures/sample-pdf.mjs'

test('小释页边标记按 PDF 文字层识别双栏、跨栏标题与单栏，缩放、滚动和重开后保持关联', {
  timeout: 75000,
}, async t => {
  const data = mkdtempSync(join(tmpdir(), 'yy-read-margins-'))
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

  // On page 1, a wide heading spans the gutter. On page 2, run the second
  // column below the first. Use a serif font with no document /Lang to
  // reproduce a zh-CN host stretching the selectable layer. Keep xref offsets.
  const pdf = samplePDF()
  const mixed = Buffer.from(pdf.toString()
    .replace('/BaseFont /Helvetica >>', '/BaseFont/Times-Roman>>')
    .replace('A small paper, page 1.', text => 'W'.repeat(text.length))
    .replace(/(A small paper, page 2\..*?)280 26 Td/, (_, prefix) => prefix + '00 -26 Td'))
  assert.equal(mixed.length, pdf.length)
  const item = { id: 'sample', name: 'Columns.pdf', kind: 'pdf', parentId: null, bookmarks: [],
    size: mixed.length, pages: 12, modified: new Date().toISOString(), deleted: false }
  const rect = (page, x, y, w) => ({ page, x: x / 612, y: (792 - y - 13) / 792, w: w / 612, h: 18 / 792 })
  const passage = 'Research on sparse attention models.'
  const groups = [
    [passage, rect(1, 52, 640, 138), rect(1, 52, 614, 122)],
    ['sparse', rect(1, 145, 640, 45)],
    ['A second column', rect(1, 332, 640, 126)],
    ['WWWWWW', rect(1, 52, 682, 100)],
    ['Single column', rect(2, 52, 640, 155)],
  ].map(([text, ...rects], i) => ({
    id: String(i).padStart(32, '0'), text, rects, color: 'yellow', highlighted: false,
    answers: [{ id: String(i), question: text, answer: '回答 ' + text, created: '2026-12-15' }],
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
      if (path === '/api/read/xiaoshi') return json({ state: 'missing', hint: '未创建' })
      if (path === '/api/read/xiaoshi/live') return json({ connected: false })
      if (path === '/api/read/items') return json([item])
      if (path === '/api/read/auto-summary') return json({ enabled: false, available: false, changed: false })
      if (path === '/api/read/items/sample/pdf') return route.fulfill({ contentType: 'application/pdf', body: mixed })
      if (path === '/api/read/items/sample/annotations') return json(groups)
      if (path === '/api/note/read-notes/sample') return json({items:[]})
    }
    errors.push(path)
    return route.abort()
  })

  const button = name => page.getByRole('button', { name, exact: true })
  const pin = name => page.locator('.rq-pin[title="' + name + '"]')
  const left = pin(passage), same = pin('sparse'), right = pin('A second column')
  const sheet = page.locator('.yy-pdf-page[data-page-number="1"]')
  const scroll = page.locator('.yy-pdf-scroller')
  const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const checkSides = async () => {
    await sheet.locator('.textLayer').waitFor()
    await left.waitFor()
    await paint()
    const paper = await sheet.boundingBox()
    // Times-Roman at 18 pt has a nominal advance of 138 pt for this line.
    const run = await sheet.locator('.textLayer').getByText('Research on sparse', { exact: true }).boundingBox()
    const advance = run.width / paper.width * 612
    assert.ok(Math.abs(advance - 138) < 2, 'text layer width in PDF points: ' + advance)
    const a = await left.boundingBox(), b = await right.boundingBox(), c = await same.boundingBox()
    assert.ok(a.x + a.width <= paper.x + .06 * paper.width)
    assert.ok(b.x >= paper.x + .94 * paper.width)
    assert.ok(c.x < paper.x + .06 * paper.width && c.y >= a.y + a.height)
    assert.ok(Math.abs(a.y - b.y) <= 1, 'same line, independent margins')
    assert.equal(await pin('WWWWWW').getAttribute('data-side'), 'right')
  }
  const open = async () => {
    await page.goto(origin)
    await button('Read').click()
    await page.getByRole('option', { name: item.name, exact: true }).dblclick()
    await checkSides()
  }
  await open()
  if (process.env.YY_TEST_SHOTS) await page.screenshot({ path: '.cache/rq-columns.png' })
  for (const marker of [left, right, same]) {
    const text = await marker.getAttribute('title')
    await marker.click()
    assert.equal((await page.locator('.rq-answer').textContent()).trim(), '回答 ' + text)
    await button('收起').click()
    await checkSides()
  }
  // The first line of a multi-line excerpt may already be above the view.
  const paper = await sheet.boundingBox()
  await scroll.evaluate((el, y) => { el.scrollTop = y - el.getBoundingClientRect().top }, paper.y + .2 * paper.height)
  await right.waitFor({ state: 'hidden' })
  assert.ok(await left.isVisible())
  assert.equal(await left.getAttribute('data-side'), 'left')
  await button('下一页').click()
  await page.locator('.yy-pdf-page[data-page-number="2"] .textLayer').waitFor()
  const single = pin('Single column')
  await single.waitFor()
  await paint()
  assert.equal(await single.getAttribute('data-side'), 'right')
  assert.ok(await left.isHidden())
  // Leave room under the text for the toolbar but not for the colour picker.
  const line = page.locator('.yy-pdf-page[data-page-number="2"] .textLayer span').filter({ hasText: 'Research on sparse' })
  await line.evaluate(el => {
    const scroller = el.closest('.yy-pdf-scroller')
    scroller.scrollTop += el.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top - scroller.clientHeight + 82
    const range = document.createRange()
    range.selectNodeContents(el)
    window.getSelection().removeAllRanges()
    window.getSelection().addRange(range)
  })
  const tools = page.getByRole('toolbar', { name: '选段工具' })
  await tools.waitFor()
  assert.equal(await tools.getAttribute('data-side'), 'bottom')
  await button('高亮颜色').click()
  await paint()
  assert.equal(await tools.getAttribute('data-side'), 'top')
  const expanded = await tools.boundingBox()
  assert.ok(expanded.y + expanded.height < (await line.boundingBox()).y)
  await page.evaluate(() => window.getSelection().removeAllRanges())
  await tools.waitFor({ state: 'hidden' })
  await scroll.evaluate(el => { el.scrollTop = 0 })
  await checkSides()
  await button('放大').click()
  await checkSides()
  // Make one column completely invisible. It must not leave its marker on
  // screen; the other column's marker remains at the correct viewport edge.
  for (let i = 0; i < 15; i++) await button('放大').click()
  for (const [side, visible, hidden] of [['left', left, right], ['right', right, left]]) {
    await scroll.evaluate((el, side) => { el.scrollLeft = side === 'left' ? 0 : el.scrollWidth }, side)
    await visible.waitFor()
    await hidden.waitFor({ state: 'hidden' })
    await sheet.locator('.textLayer').waitFor()
    await paint()
    const view = await scroll.boundingBox(), marker = await visible.boundingBox()
    assert.ok(marker.x >= view.x && marker.x + marker.width <= view.x + view.width)
    assert.equal(await visible.getAttribute('data-side'), side)
  }
  await open()
  assert.deepEqual(errors, [])
})
