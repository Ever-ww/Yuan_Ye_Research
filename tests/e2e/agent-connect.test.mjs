import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

test('Agent 忽略旧版客户端标记，刷新后直接载入 Orca 提供的新版网页', { timeout: 60000 }, async t => {
  const server = await createServer({
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    logLevel: 'error',
  })
  await server.listen()
  t.after(() => server.close())
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await returningUser(page)
  page.setDefaultTimeout(10000)
  await page.route('**/api/read/providers*', route => {
    if (route.request().method() !== 'GET') return route.abort()
    return route.fulfill({ json: [
      { id: 'deepl', name: 'DeepL', kind: 'engine', configured: false, local: false, models: [], revision: 'mock', agent: '' },
    ] })
  })
  const origin = 'http://127.0.0.1:6768'
  const requests = []
  let version = 1
  // A previous YY server may still report a local bundle. It must never select the iframe source.
  await page.route('**/api/orca/status', route => route.fulfill({ json: { available: true, webClientReady: true } }))
  await page.route(origin + '/**', route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    requests.push([request.method(), path])
    if (path === '/web-index.html') {
      return route.fulfill({
        contentType: 'text/html',
        body: `<title>Orca Web</title><h1></h1><script src="./assets/app-${version}.js"></script>`,
      })
    }
    if (path === `/assets/app-${version}.js`) {
      return route.fulfill({
        contentType: 'text/javascript',
        body: `document.querySelector("h1").textContent = "Orca Web ${version}"`,
      })
    }
    return route.abort()
  })

  await page.goto('http://127.0.0.1:' + server.httpServer.address().port)
  await page.getByRole('button', { name: '已有配对？', exact: true }).click()
  await page.getByLabel('下次直接进入工作区').check()
  await page.getByRole('button', { name: '使用已有连接', exact: true }).click()
  const frame = page.locator('iframe.orca-frame')
  const agent = frame.contentFrame()
  const heading = agent.getByRole('heading')
  await heading.waitFor()
  assert.equal(await frame.getAttribute('src'), origin + '/web-index.html')
  assert.equal(await heading.evaluate(() => document.referrer), '')
  assert.equal(await heading.innerText(), 'Orca Web 1')
  assert.ok(await page.locator('.mode-rail .yy-logo').isVisible())
  await heading.evaluate(() => localStorage.setItem('test-preference', 'dark'))
  assert.equal(await page.evaluate(() => localStorage.getItem('test-preference')), null)

  version++
  await page.reload()
  await agent.getByRole('heading', { name: 'Orca Web 2' }).waitFor()
  assert.equal(await heading.evaluate(() => localStorage.getItem('test-preference')), 'dark')
  assert.deepEqual(requests, [
    ['GET', '/web-index.html'], ['GET', '/assets/app-1.js'],
    ['GET', '/web-index.html'], ['GET', '/assets/app-2.js'],
  ])
})
