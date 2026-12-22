import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { samplePDF } from '../fixtures/sample-pdf.mjs'
import { pdfStandardFonts } from '../../vite.config.mjs'

test('Write 引导只在手动确认后编译示例，关闭后恢复项目库，未安装时可查阅 TinyTeX', {
  timeout: 90000,
}, async t => {
  const { output } = await build({
    root: fileURLToPath(new URL('../../frontend/', import.meta.url)),
    configFile: false, publicDir: false, logLevel: 'error', build: { write: false, minify: false },
  })
  const files = new Map(output.map(file => ['/' + file.fileName, file]))
  const mime = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css',
    png: 'image/png', svg: 'image/svg+xml' }
  const origin = 'http://127.0.0.1:5173'
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1370, height: 850 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(8000)
  const unexpected = [], posts = []
  let engines = []
  page.on('pageerror', error => unexpected.push(error.message))
  await page.addInitScript(() => {
    if (window !== top || localStorage.getItem('yy.tours.v1')) return
    localStorage.setItem('yy.tours.v1', JSON.stringify({ global: { state: 'done' } }))
    localStorage.setItem('yy.plugins.disabled.v1', JSON.stringify(['agent', 'read', 'note', 'skills']))
  })
  // The actual ZIP, compiler and import preview are tested by test_walkthrough.py.
  // Intercept every browser request. A request for a project, a Bot or an
  // external installation URL without a user click is a test failure.
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname
    const json = body => route.fulfill({ json: body })
    if (url.origin === origin && req.method() === 'GET') {
      const item = files.get(path)
      if (item) return route.fulfill({ contentType: mime[path.split('.').at(-1)] || 'application/octet-stream',
        body: item.type === 'chunk' ? item.code : Buffer.from(item.source) })
      if (path.startsWith('/pdfjs/standard_fonts/')) {
        const source = pdfStandardFonts.get(path.slice('/pdfjs/standard_fonts/'.length))
        if (source) return route.fulfill({ body: await readFile(source) })
      }
      if (path === '/api/write/projects') return json([])
      if (path === '/api/write/compilers') return json({ engines })
      if (path === '/api/write/sample') return json({ main: 'main.tex', files: {
        'main.tex': '\\documentclass{article}', 'sections/analysis.tex': '\\section{Counting attention pairs}',
      } })
      if (path === '/api/write/sample.zip') return route.fulfill({
        contentType: 'application/zip', body: Buffer.from('sample-archive'),
      })
    }
    if (url.origin === origin && path === '/api/write/sample/compile' && req.method() === 'POST') {
      posts.push({ action: req.headers()['x-yy-action'], body: req.postDataJSON() })
      return route.fulfill({ contentType: 'application/pdf', body: samplePDF() })
    }
    unexpected.push(req.method() + ' ' + path)
    return route.abort()
  })
  const guide = page.getByRole('dialog', { name: '入门引导', exact: true })
  const step = title => guide.getByText(title, { exact: true }).waitFor()
  const navigate = name => guide.getByRole('button', { name, exact: true }).click()
  const pointsTo = id => page.waitForFunction(id => {
    const control = document.querySelector('[data-guide="' + id + '"]')
    const ring = document.querySelector('.yy-tour-ring:not([hidden])')
    if (!control || !ring) return false
    const box = control.getBoundingClientRect(), rect = ring.getBoundingClientRect()
    return Math.abs(box.x - rect.x) <= 6 && Math.abs(box.y - rect.y) <= 6 &&
      Math.abs(box.width - rect.width) <= 11 && Math.abs(box.height - rect.height) <= 11
  }, id)
  async function checkLayout(label) {
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 780 })
      assert.ok(await page.locator('.ww-sample').evaluate(node => node.scrollWidth <= node.clientWidth))
      if (label === 'preview') {
        await page.waitForFunction(() => {
          const panel = document.querySelector('.ws-page')
          const sheet = panel?.querySelector('.wp-sheet')
          if (!sheet?.querySelector('canvas') || !sheet.querySelector('.wp-text')) return false
          const available = panel.clientWidth - 2 * parseFloat(getComputedStyle(panel).paddingLeft)
          return Math.abs(sheet.clientWidth - available) <= 2 &&
            Math.abs(sheet.clientHeight - sheet.clientWidth * 792 / 612) <= 2
        })
      } else {
        await page.waitForFunction(dialog => {
          const box = dialog.getBoundingClientRect()
          return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight
        }, await guide.elementHandle())
      }
      if (process.env.YY_TEST_SHOTS) await page.screenshot({ path: `.cache/yy-write-tour-${label}-${width}.png` })
    }
  }
  const button = name => page.getByRole('button', { name, exact: true })
  await page.goto(origin + '/index.html?plugin=write')
  await step('在项目库开始写作')
  await pointsTo('write-example')
  // Reading the guide without opening a sample must never target or compile
  // a project. Opening the sample from a later step keeps that step active.
  for (const title of ['找到论文的入口', '选择本机编译器', '生成第一份 PDF', '把模板保存到本机']) {
    await navigate('下一步')
    await step(title)
    await pointsTo('write-example')
    await button('打开示例论文').waitFor()
  }
  await navigate('上一步')
  await step('生成第一份 PDF')
  assert.equal(await page.locator('.ww-sample').count(), 0)
  await button('打开示例论文').click()
  await pointsTo('write-try-compile')
  await step('生成第一份 PDF')
  // An asynchronous completion from another project must not advance this guide.
  await page.locator('.ww-library').evaluate(el => el.dispatchEvent(new CustomEvent('write:compiled', {bubbles:true})))
  await step('生成第一份 PDF')
  assert.deepEqual(posts, [])
  await button('关闭示例').click()
  await pointsTo('write-example')
  await step('生成第一份 PDF')
  await navigate('上一步')
  await step('选择本机编译器')
  await button('示例论文').click()
  await pointsTo('write-engine')
  await step('选择本机编译器')
  await navigate('上一步')
  await pointsTo('write-source-files')
  await navigate('上一步')
  await step('从当前示例开始')
  await pointsTo('write-source-files')
  assert.equal(await button('打开示例论文').count(), 0)
  await button('关闭示例').click()
  await step('在项目库开始写作')
  await pointsTo('write-example')
  await button('打开示例论文').click()
  await step('找到论文的入口')
  await button('sections/analysis.tex').click()
  await step('选择本机编译器')
  await checkLayout('source')
  assert.match(await page.locator('.ws-source').textContent(), /Counting attention pairs/)
  const install = page.getByRole('link', { name: /安装 TinyTeX/ })
  assert.match(await install.getAttribute('href'), /^https:\/\/github.com\/rstudio\/tinytex-releases/)
  assert.ok(await button('编译示例').isDisabled())
  engines = ['pdflatex', 'xelatex']
  await button('重新检测编译环境').click()
  await page.getByLabel('示例编译器').selectOption('xelatex')
  await guide.getByRole('button', { name: '下一步', exact: true }).click()
  await step('生成第一份 PDF')
  assert.deepEqual(posts, [])
  await button('编译示例').click()
  await step('把模板保存到本机')
  await page.locator('.ws-page canvas').first().waitFor()
  assert.deepEqual(posts, [{ action: '1', body: { engine: 'xelatex' } }])
  const pdf = await page.getByRole('link', { name: '下载 PDF' }).getAttribute('href')
  assert.ok(pdf.startsWith('blob:'))
  const [download] = await Promise.all([page.waitForEvent('download'), button('下载示例 ZIP').click()])
  assert.equal(download.suggestedFilename(), 'Sparse-Attention.zip')
  assert.equal((await readFile(await download.path())).toString(), 'sample-archive')
  await guide.waitFor({ state: 'hidden' })
  await checkLayout('preview')
  await button('关闭示例').click()
  await button('导入 ZIP').waitFor()
  assert.equal(await page.locator('.ww-sample').count(), 0)
  assert.equal(await page.evaluate(url => fetch(url).then(() => true, () => false), pdf), false)
  await page.reload()
  await button('示例论文').click()
  await button('main.tex').waitFor()
  assert.ok(!await guide.isVisible())
  assert.equal(await page.locator('.ws-page canvas').count(), 0)
  await page.locator('.ww-sample').evaluate(el => {
    el.dispatchEvent(new CustomEvent('yy:open-settings', { bubbles: true, detail: { id: '@guides' } }))
  })
  await button('清理示例数据').click()
  assert.equal(await page.locator('.ww-sample').count(), 0)
  assert.equal(posts.length, 1)
  assert.deepEqual(unexpected, [])
})
