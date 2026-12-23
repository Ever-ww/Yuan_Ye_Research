import assert from 'node:assert/strict'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'
import { returningUser } from '../fixtures/returning-user.mjs'

test('桌面端和网页共用服务，打开窗口不关闭原会话，首次配对限定此电脑', { timeout: 60000 }, async t => {
  // Serve only the frontend. Never load the workspace middleware or contact a real Orca instance.
  const cache = await mkdtempDisposable(join(tmpdir(), 'yy-agent-desktop-'))
  t.after(() => cache.remove())
  const server = await createServer({
    configFile: false, publicDir: false, logLevel: 'error',
    root: fileURLToPath(new URL('../../frontend/', import.meta.url)),
    // Prebundle the connection controls' icons instead of serving every Lucide module separately.
    cacheDir: cache.path,
    optimizeDeps: { noDiscovery: true, include: ['lucide'] },
    server: { host: '127.0.0.1', port: 0, hmr: false },
  })
  await server.listen()
  t.after(() => server.close())
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({
    viewport: { width: 1080, height: 660 }, colorScheme: 'light', serviceWorkers: 'block',
  })
  await returningUser(page)
  page.setDefaultTimeout(10000)
  const calls = [], errors = []
  let frameLoads = 0
  const online = { available: true, supported: true, installed: true, running: true, operation: null }
  const offline = { ...online, available: false, running: false }
  let state = { ...online, available: false }
  const launch = Promise.withResolvers()
  let denyLaunch = true
  let failWindow = false
  page.on('pageerror', error => errors.push(error.message))
  await page.routeWebSocket('**/*', socket => socket.close())
  await page.route('**/*', async route => {
    const req = route.request()
    const { origin: host, pathname, search } = new URL(req.url())
    if (req.method() === 'GET' && req.url() === 'http://127.0.0.1:6768/web-index.html') {
      frameLoads++
      return route.fulfill({ contentType: 'text/html', body: '<textarea></textarea>' })
    }
    if (host !== origin) return route.abort()
    if (req.method() === 'GET') {
      if (!pathname.startsWith('/api/')) return route.continue()
      if (/^\/api\/yy\/services\/(read|write|note|skills)$/.test(pathname)) {
        return route.fulfill({ json: { state: 'idle', busy: false, live: false } })
      }
      if (pathname !== '/api/orca/status') return route.fulfill({ json: [] })
      return route.fulfill(state ? { json: state } : { status: 503, json: { error: '暂时不可用' } })
    }
    const headers = req.headers()
    calls.push([pathname, headers['x-yy-instance']])
    if (req.method() !== 'POST' || headers.origin !== origin || headers['x-yy-action'] !== '1' ||
        search || req.postData() !== null) errors.push('unexpected command: ' + pathname)
    if (pathname === '/api/orca/pair') return route.fulfill({
      status: 409, json: { code: 'desktop-running', error: '示例' },
    })
    if (pathname !== '/api/orca/desktop') return route.abort()
    if (denyLaunch) return route.fulfill({ status: 409, json: { error: '模拟启动失败' } })
    await launch.promise
    state = online
    if (failWindow) return route.fulfill({ status: 503, json: { error: '模拟窗口打开失败' } })
    return route.fulfill({ json: { ok: true } })
  })

  const button = name => page.getByRole('button', { name, exact: true })
  const heading = name => page.getByRole('heading', { name, exact: true }).waitFor()
  const connect = button('连接本机 Orca')
  const start = button('启动 Orca 后台')
  const both = page.getByRole('checkbox', { name: '同时打开 Orca 桌面端' })
  const frame = page.locator('.orca-frame')
  const draft = frame.contentFrame().getByRole('textbox')
  const poll = async () => {
    const next = page.waitForResponse('**/api/orca/status')
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await (await next).finished()
  }
  await page.goto(origin)
  await heading('等待 Orca 网页服务')
  assert.ok(await start.isHidden() && await both.isHidden())
  assert.equal(await button('一键切换到后台').count(), 0)
  state = online
  await poll()
  await connect.waitFor()
  await button('已有配对？').click()
  await button('使用已有连接').click()
  await draft.fill('draft')
  state = { ...online, operation: 'desktop' }
  await poll()
  assert.equal(await draft.inputValue(), 'draft')
  state = null
  await poll()
  assert.ok(await frame.isVisible())
  state = online
  await poll()
  assert.deepEqual(calls, [])
  await page.locator('nav [data-plugin="agent"]').click()
  await connect.click()
  const back = button('返回本机连接')
  await back.waitFor()
  await page.getByText(/共享此电脑.*此电脑.*创建链接/).waitFor()
  assert.ok(await frame.isHidden())
  const field = page.getByLabel('Pairing URL or code')
  const external = Buffer.from(JSON.stringify({ v:2, scope:'runtime', endpoint:'wss://example.invalid',
    deviceToken:'mock', publicKeyB64:'mock' })).toString('base64url')
  await field.fill(external)
  await button('Connect').click()
  await page.getByRole('alert').filter({hasText:'127.0.0.1:6768'}).waitFor()
  await back.click()
  await button('返回工作区').click()
  assert.equal(await draft.inputValue(), 'draft')
  assert.equal(frameLoads, 1)
  const pair = ['/api/orca/pair', undefined]
  const desktop = ['/api/orca/desktop', undefined]
  assert.deepEqual(calls, [pair])

  state = offline
  await page.setViewportSize({ width: 320, height: 568 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.reload()
  await start.waitFor()
  assert.equal(await both.isChecked(), false)
  await both.check()
  await page.getByText(/两个界面共用同一个 Orca/).waitFor()
  assert.ok(await page.locator('.orca-status-card').evaluate(el => el.scrollWidth <= el.clientWidth))
  await start.evaluate(button => button.click())
  assert.deepEqual(calls, [pair])
  await start.click()
  await page.getByText('模拟启动失败').waitFor()
  assert.ok(await both.isChecked())
  denyLaunch = false
  try {
    await start.click()
    await heading('正在启动 Orca 后台并打开桌面端')
    assert.ok(await start.isHidden())
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  } finally {
    launch.resolve()
  }
  await connect.waitFor()
  assert.deepEqual(calls, [pair, desktop, desktop])
  state = offline
  failWindow = true
  await poll()
  await start.waitFor()
  await both.check()
  await start.click()
  await heading('Orca 网页服务已就绪')
  await page.getByText('模拟窗口打开失败').waitFor()
  await button('继续使用网页版').click()
  await connect.waitFor()
  assert.deepEqual(calls, [pair, desktop, desktop, desktop])
  assert.deepEqual(errors, [])
})
