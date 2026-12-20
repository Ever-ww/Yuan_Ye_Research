import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'
import { samplePDF } from '../fixtures/sample-pdf.mjs'

test('Write 编译预览支持翻页、缩放、双向定位、显式引用和临时翻译', { timeout: 75000 }, async t => {
  const temp = mkdtempSync(join(tmpdir(), 'yy-write-preview-'))
  let browser, server
  t.after(async () => {
    await browser?.close()
    await server?.close()
    rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  server = await createServer({ server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    cacheDir: join(temp, 'vite'), optimizeDeps: { noDiscovery: true,
      include: ['lucide', 'pdfjs-dist/legacy/build/pdf.mjs'] }, logLevel: 'error' })
  await server.listen()
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(12000)
  const errors = [], syncs = []
  page.on('pageerror', error => errors.push(error.message))
  const pdf = samplePDF('Test Preview')
  await page.route('**/*', route => {
    const request = route.request()
    const { pathname, origin: host } = new URL(request.url())
    if (host === origin) {
      if (pathname === '/test-preview') return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><meta charset="utf-8"><div class="yy-shell"><div class="ww ww-root" style="grid-column:2; width:690px;height:870px;"></div></div>' })
      if (!pathname.startsWith('/api/')) return route.continue()
      if (pathname === '/api/write/projects/test/build') {
        return route.fulfill({ json: { ok: true, hasPdf: true, revision: 'v1', engine: 'xelatex', log: '', issues: [] } })
      }
      if (pathname === '/api/write/projects/test/pdf') return route.fulfill({ contentType: 'application/pdf', body: pdf })
      if (pathname === '/api/write/projects/test/synctex') {
        const body = request.postDataJSON()
        syncs.push(body)
        return route.fulfill({ json: body.path ? { page: 4, x: 50, y: 145, width: 70, height: 14 }
          : { path: 'sections/intro.tex', line: 3, column: 5, endLine: 3, exact: true } })
      }
    }
    errors.push(request.method() + ' ' + pathname)
    return route.abort()
  })
  await page.goto(origin + '/test-preview')
  await page.evaluate(async () => {
    await import('/src/shell/style.css')
    await import('/src/plugins/write/write.css')
    const { createPreview } = await import('/src/plugins/write/preview/index.ts')
    window.calls = []
    window.preview = createPreview(document.querySelector('.ww-root'), 'test', {
      quote: value => window.calls.push(['quote', value]),
      translate: (text, rect) => window.calls.push(['translate', text, rect.width > 0]),
      source: (...point) => window.calls.push(['source', ...point]),
      notify: text => window.calls.push(['notify', text]),
    })
  })
  const button = name => page.getByRole('button', { name, exact: true })
  const field = page.getByLabel('预览页码')
  const selection = async () => {
    const line = page.locator('.wp-sheet[data-page="1"] .wp-text span').filter({ hasText: 'Research on sparse' }).first()
    await line.waitFor()
    await line.evaluate(node => {
      const selection = getSelection()
      selection.removeAllRanges()
      const range = document.createRange()
      range.selectNodeContents(node)
      selection.addRange(range)
    })
    await button('引用').waitFor()
  }
  await selection()
  assert.deepEqual(syncs, [])
  assert.deepEqual(await page.evaluate(() => window.calls), [])
  await button('翻译').click()
  assert.deepEqual(await page.evaluate(() => window.calls), [['translate', 'Research on sparse', true]])
  assert.deepEqual(syncs, [])
  await selection()
  await button('引用').click()
  await page.waitForFunction(() => window.calls.length === 2)
  assert.deepEqual(await page.evaluate(() => window.calls[1]), ['quote', {
    text: 'Research on sparse', page: 1, path: 'sections/intro.tex', line: 3, column: 5, endLine: 3, revision: 'v1',
  }])
  assert.equal(syncs.length, 1)
  assert.ok(syncs[0].x > 50 && syncs[0].y > 130)
  await selection()
  await button('定位源码').click()
  await page.waitForFunction(() => window.calls.length === 3)
  assert.deepEqual(await page.evaluate(() => window.calls[2]), ['source', 'sections/intro.tex', 3, 5])
  await page.evaluate(() => window.preview.locate('sections/intro.tex', 3))
  await page.locator('.wp-sheet[data-page="4"] .wp-box').waitFor()
  assert.equal(await field.inputValue(), '4')
  await button('预览下一页').click()
  assert.equal(await field.inputValue(), '5')
  await page.getByLabel('预览缩放').selectOption('page')
  await button('放大预览').click()
  await button('还原预览').waitFor()
  await page.keyboard.press('Escape')
  await button('放大预览').waitFor()
  await page.evaluate(() => window.preview.refresh({ ok: false, hasPdf: true }))
  assert.equal(await field.inputValue(), '5')
  await page.evaluate(() => window.preview.refresh({ ok: false, previewWithErrors: true, hasPdf: true, revision: 'v1-draft' }))
  await page.getByText('PDF 预览含排版错误').waitFor()
  assert.match(await page.getByRole('link', {name:'下载含排版错误的预览 PDF'}).getAttribute('href'), /v1-draft/)
  const closeWarning = button('关闭排版错误提示')
  await closeWarning.press('Enter')
  assert.ok(await page.locator('.wp-warning').isHidden())
  assert.ok(await page.locator('.wp-area').evaluate(area => document.activeElement === area))
  assert.equal(await field.inputValue(), '5')
  await page.evaluate(() => window.preview.refresh({ ok: false, previewWithErrors: true, hasPdf: true, revision: 'v1-draft' }))
  assert.ok(await closeWarning.isVisible(), 'a new compile can report errors on the same source revision')
  await page.evaluate(() => window.preview.refresh({ ok: true, hasPdf: true, revision: 'v2' }))
  assert.equal(await page.locator('.wp-warning').isVisible(),false)
  await page.locator('.wp-sheet[data-page="5"] .wp-text').waitFor()
  assert.equal(await field.inputValue(), '5')
  await page.setViewportSize({width: 360, height: 680})
  await page.evaluate(() => document.querySelector('.ww-root').style.width = '300px')
  const bounds = await page.locator('.wp-toolbar').evaluate(node => [node.scrollWidth, node.clientWidth])
  assert.ok(bounds[0] <= bounds[1])
  await page.evaluate(() => window.preview.destroy())
  assert.equal(await page.locator('.wp-preview').count(), 0)
  assert.deepEqual(errors, [])
})
