import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer, preview } from 'vite'
import { samplePDF } from '../fixtures/sample-pdf.mjs'

test('小释放大阅读保留段落、草稿和分页，遮罩、还原和 Esc 返回选段，收起后可重开', {
  timeout: 75000,
}, async t => {
  const data = mkdtempSync(join(tmpdir(), 'yy-read-expand-'))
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
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))

  // Only the application assets come from Vite. A mode change must never send a question.
  const pdf = samplePDF()
  const item = { id: 'sample', name: 'Notes.pdf', kind: 'pdf', parentId: null, bookmarks: [],
    size: pdf.length, pages: 12, modified: new Date().toISOString(), deleted: false }
  const passages = Array.from({ length: 48 }, (_, i) =>
    '第 ' + (i + 1) + ' 段。只计算部分相关词之间的注意力，减少长序列的计算量。')
  const group = {
    id: '1'.padStart(32, '0'), text: 'Research on sparse', highlighted: false,
    rects: [{ page: 1, x: 52 / 612, y: 139 / 792, w: 160 / 612, h: 18 / 792 }],
    answers: [
      { id: 'a', question: '先看一个例子', answer: '只关注附近的几个词。' },
      { id: 'b', question: '解释一下稀疏注意力', answer: passages.join('\n\n') },
    ],
  }
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname
    const json = body => route.fulfill({ json: body })
    if (url.origin === origin && req.method() === 'PATCH' && path === '/api/read/items/sample') return json(item)
    if (url.origin === origin && req.method() === 'GET') {
      if (!path.startsWith('/api/')) return route.continue()
      if (path === '/api/orca/status') return json({ available: false })
      if (path === '/api/read/providers') return json([{ id: 'google', name: 'Google 翻译', models: [], kind: 'engine' }])
      if (path === '/api/read/xiaoshi') return json({ state: 'ready', model: 'demo', revision: 'r1', hint: '' })
      if (path === '/api/read/xiaoshi/live') return json({ connected: true })
      if (path === '/api/read/items') return json([item])
      if (path === '/api/read/auto-summary') return json({ enabled: false, available: false, changed: false })
      if (path === '/api/read/items/sample/pdf') return route.fulfill({ contentType: 'application/pdf', body: pdf })
      if (path === '/api/read/items/sample/annotations') return json([group])
      if (path === '/api/note/read-notes/sample') return json({items:[]})
    }
    errors.push(req.method() + ' ' + path)
    return route.abort()
  })

  const bubble = page.getByRole('dialog', { name: '问一问小释', exact: true })
  const button = name => bubble.getByRole('button', { name, exact: true })
  const pin = page.locator('.rq-pin:visible')
  const modal = page.locator('dialog:modal')
  const draft = bubble.getByLabel('向小释提问')
  const scroll = bubble.locator('.rq-scroll')
  const answer = bubble.locator('.rq-answer')
  const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const shot = async state => {
    if (process.env.YY_TEST_SHOTS) await page.screenshot({ path: '.cache/read-expand-' + state + '.png' })
  }
  const expand = async () => {
    await button('放大').click()
    await modal.waitFor()
    await button('还原').waitFor()
    await paint()
    assert.equal(await page.locator('.rq-bubble:visible').count(), 1)
    const bounds = await modal.boundingBox()
    const { width, height } = page.viewportSize()
    assert.ok(bounds.x > 0 && bounds.y > 0)
    assert.ok(Math.abs(2 * bounds.x + bounds.width - width) < 4, '应在整个网页水平居中')
    assert.ok(Math.abs(2 * bounds.y + bounds.height - height) < 4, '应在整个网页垂直居中')
    return bounds
  }
  const restored = async () => {
    await modal.waitFor({ state: 'hidden' })
    await button('放大').waitFor()
    await paint()
    assert.equal(await draft.inputValue(), '保留尚未发送的追问')
    assert.equal(await pin.count(), 0)
  }
  // Compare the visible passage rather than pixels, since the text reflows on expansion.
  const centerParagraph = i => answer.locator('p').nth(i).evaluate(p => {
    const pane = p.closest('.rq-scroll')
    pane.scrollTop += p.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientHeight / 2
  })
  const paragraphVisible = async i => {
    const pane = await scroll.boundingBox(), line = await answer.locator('p').nth(i).boundingBox()
    assert.ok(line.y < pane.y + pane.height && line.y + line.height > pane.y, '阅读位置应保留在第 ' + (i + 1) + ' 段')
  }

  await page.goto(origin)
  await page.getByRole('button', { name: 'Read', exact: true }).click()
  await page.getByRole('option', { name: item.name, exact: true }).dblclick()
  await page.locator('.yy-pdf-page[data-page-number="1"] .textLayer').waitFor()
  await pin.click()
  await answer.locator('p').nth(47).waitFor()
  await draft.fill('保留尚未发送的追问')
  await centerParagraph(21)
  await paint()
  await paragraphVisible(21)
  const original = await bubble.boundingBox()
  const height = (await scroll.boundingBox()).height
  await shot('bubble')
  const large = await expand()
  assert.ok(large.width > original.width && (await scroll.boundingBox()).height > height)
  assert.equal(await draft.inputValue(), '保留尚未发送的追问')
  await paragraphVisible(21)
  await shot('modal')
  const content = await scroll.boundingBox()
  await page.mouse.move(content.x + 60, content.y + 80)
  await page.mouse.down()
  await page.mouse.move(large.x / 2, content.y + 80, { steps: 4 })
  await page.mouse.up()
  assert.ok(await modal.isVisible(), '从正文拖选到遮罩不应退出')
  await page.mouse.click(large.x / 2, large.y + large.height / 2)
  await restored()
  await paragraphVisible(21)
  assert.deepEqual(await bubble.boundingBox(), original)

  await expand()
  await button('上一条问答').click()
  await answer.getByText(group.answers[0].answer).waitFor()
  await button('还原').click()
  await restored()
  assert.equal(await bubble.locator('nav span').innerText(), '1 / 2')
  await expand()
  await button('下一条问答').click()
  await answer.locator('p').nth(47).waitFor()
  await centerParagraph(26)
  await button('删除问答').click()
  await button('删除本条问答').waitFor()
  await page.keyboard.press('Escape')
  await button('删除本条问答').waitFor({ state: 'hidden' })
  assert.ok(await modal.isVisible(), '第一次 Esc 仅关闭问答菜单')
  await page.keyboard.press('Escape')
  await restored()
  await paragraphVisible(26)

  await expand()
  await button('收起').click()
  await pin.waitFor()
  assert.equal(await modal.count(), 0)
  await pin.click()
  await restored()
  assert.equal(await bubble.locator('nav span').innerText(), '2 / 2')
  await page.setViewportSize({ width: 320, height: 680 })
  await paint()
  const fits = () => bubble.evaluate(el => {
    // The draggable edges extend outside the small bubble by design. Check
    // those against the viewport, and the visible controls against their card.
    const modal = el.matches(':modal')
    const handles = [...el.querySelectorAll('[data-resize]')].filter(node => node.getClientRects().length)
    if (handles.length !== (modal ? 0 : 8)) return false
    if (![el, ...handles].every(part => {
      const r = part.getBoundingClientRect()
      return r.left >= 0 && r.right <= innerWidth
    })) return false
    const parts = [...el.querySelectorAll('header, .rq-card, .rq-scroll, .rq-compose')]
    if (modal) parts.push(el)
    return parts.every(part => part.scrollWidth <= part.clientWidth)
  })
  assert.ok(await fits(), '窄屏气泡应完整显示操作栏')
  await expand()
  assert.ok(await fits(), '窄屏弹窗不应横向溢出')
  await shot('narrow')
  await button('还原').click()
  await restored()
  assert.deepEqual(errors, [])
})
