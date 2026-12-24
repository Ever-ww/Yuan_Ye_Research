import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'
import { returningUser } from '../fixtures/returning-user.mjs'

test('桌面端和网页共用服务，确认有效后才切换并配对，异常响应不打开手动配对', { timeout: 60000 }, async t => {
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
  const switched = Promise.withResolvers()
  let invalidResponse
  let confirmId
  let rejectSwitch = true
  let failStart = false
  let switching = false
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
      if (switching) errors.push('status poll during switch')
      return route.fulfill(state ? { json: state } : { status: 503, json: { error: '暂时不可用' } })
    }
    const headers = req.headers()
    calls.push([pathname, headers['x-yy-instance']])
    if (req.method() !== 'POST' || headers.origin !== origin || headers['x-yy-action'] !== '1' ||
        search || req.postData() !== null) errors.push('unexpected command: ' + pathname)
    if (pathname === '/api/orca/switch-and-pair') {
      if (!confirmId || confirmId !== headers['x-yy-confirmation']) errors.push('missing or stale switch confirmation')
      if (rejectSwitch) return route.fulfill({ status: 409, json: { error: '模拟桌面端拒绝退出' } })
      if (failStart) {
        state = offline
        return route.fulfill({ status: 503, json: { error: '模拟切换后启动失败' } })
      }
      switching = true
      await switched.promise
      switching = false
      state = online
      return route.fulfill({ json: { ok: true, pairing: 'orca://pair?code=mockDesktopOffer' } })
    }
    if ('x-yy-confirmation' in headers) errors.push('unexpected switch confirmation')
    if (pathname === '/api/orca/pair') {
      if (invalidResponse) return route.fulfill(invalidResponse)
      confirmId = randomUUID()
      return route.fulfill({ status: 409, json: { code: 'desktop-running', confirmId, error: '示例' } })
    }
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
  const pair = ['/api/orca/pair', undefined]
  const change = button('一键切换到后台')
  const waitForRecovery = async () => {
    await heading('等待 Orca 网页服务')
    await page.clock.fastForward(13000)
    await heading('Orca 网页服务未就绪')
    await connect.waitFor()
    assert.ok(await button('手动配对').isHidden() && await button('使用已有连接').isHidden())
    assert.ok(await change.isHidden() && await frame.isHidden())
  }
  await page.clock.install()
  await page.goto(origin)
  await heading('等待 Orca 网页服务')
  assert.ok(await start.isHidden() && await both.isHidden())
  assert.equal(await button('一键切换到后台').count(), 0)
  await waitForRecovery()
  assert.equal(frameLoads, 0)
  assert.deepEqual(calls, [])
  invalidResponse = { status: 409, json: { error: '模拟端口无法核实' } }
  await connect.click()
  await page.getByText('模拟端口无法核实').waitFor()
  assert.ok(await change.isHidden())
  invalidResponse = undefined
  await connect.click()
  await change.waitFor()
  await poll()
  await change.waitFor()
  await button('取消').click()
  await heading('Orca 网页服务未就绪')
  assert.deepEqual(calls.splice(0), [pair, pair])
  assert.equal(frameLoads, 0)
  state = online
  await button('重新检测').click()
  await heading('本机 Orca 已就绪')
  await connect.waitFor()
  await button('已有配对？').click()
  await button('使用已有连接').click()
  await draft.fill('draft')
  state = { ...online, available: false }
  await poll()
  await waitForRecovery()
  await page.locator('nav [data-plugin="agent"]').click()
  state = online
  await poll()
  await draft.waitFor()
  assert.equal(await draft.inputValue(), 'draft')
  assert.equal(frameLoads, 1)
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
  const field = page.getByLabel('Pairing URL or code')
  for (const response of [
    { status: 409, json: { code: 'desktop-running', error: '请创建链接' } },
    { status: 409, json: { code: 'desktop-running', confirmId: 'bad-id' } },
    { status: 404, body: 'Not found' },
    { status: 200, json: { ok: true, pairing: 'invalid' } },
    { status: 200, json: { code: 'desktop-running', ok: true, pairing: 'orca://pair?code=mockDesktopOffer' } },
  ]) {
    invalidResponse = response
    await connect.click()
    await page.getByRole('alert').filter({ hasText: '无法确认 Orca 的连接状态' }).waitFor()
    assert.ok(await connect.isEnabled() && await button('手动配对').isVisible())
    assert.ok(await change.isHidden() && await field.isHidden() && await frame.isHidden())
    assert.deepEqual(calls.splice(0), [pair])
  }
  invalidResponse = undefined
  await button('返回工作区').click()
  assert.equal(await draft.inputValue(), 'draft')
  assert.equal(frameLoads, 1)
  const desktop = ['/api/orca/desktop', undefined]
  assert.deepEqual(calls, [])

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
  assert.deepEqual(calls, [])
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
  assert.deepEqual(calls, [desktop, desktop])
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
  assert.deepEqual(calls, [desktop, desktop, desktop])
  calls.length = 0
  const cancel = button('取消')
  const switchAndPair = ['/api/orca/switch-and-pair', undefined]
  const noLeak = async () => {
    const state = await page.evaluate(() => JSON.stringify([
      document.documentElement.outerHTML, localStorage, sessionStorage, history.state,
      location.href, performance.getEntriesByType('resource').map(entry => entry.name),
    ]))
    assert.ok(!state.includes(confirmId) && !state.includes('mockDesktopOffer'))
  }
  await connect.click()
  await heading('检测到 Orca 桌面端正在运行')
  await change.waitFor()
  assert.ok(await field.isHidden())
  assert.ok(await cancel.evaluate(el => document.activeElement === el))
  const card = page.getByRole('region', { name: '本机配对' })
  assert.match(await card.innerText(), /关闭桌面端.*自动.*配对.*中断.*保存/)
  assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth))
  await noLeak()
  await change.evaluate(el => el.click())
  await cancel.click()
  await connect.waitFor()
  await connect.click()
  await change.waitFor()
  await page.keyboard.press('Escape')
  await connect.waitFor()
  assert.deepEqual(calls, [pair, pair])
  await connect.click()
  await change.click()
  await card.getByRole('alert').filter({ hasText: '模拟桌面端拒绝退出' }).waitFor()
  assert.ok(await connect.isEnabled() && await change.isHidden())
  assert.deepEqual(calls, [pair, pair, pair, switchAndPair])
  await noLeak()
  rejectSwitch = false
  failStart = true
  await connect.click()
  await change.click()
  await start.waitFor()
  await page.locator('.orca-status-card').getByRole('alert').filter({ hasText: '模拟切换后启动失败' }).waitFor()
  assert.deepEqual(calls, [pair, pair, pair, switchAndPair, pair, switchAndPair])
  failStart = false
  state = online
  await poll()
  await connect.waitFor()
  calls.length = 0
  await page.setViewportSize({ width: 1080, height: 660 })
  await connect.click()
  try {
    const request = page.waitForRequest('**/api/orca/switch-and-pair')
    await change.click()
    await request
    const waiting = button('正在切换并配对…')
    await waiting.waitFor()
    // A desktop window closing can re-focus the browser while the port is unavailable.
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    assert.ok(await waiting.isDisabled())
    assert.ok(await change.isHidden() && await cancel.isHidden() && await field.isHidden())
    await noLeak()
  } finally {
    switched.resolve()
  }
  await draft.waitFor()
  assert.equal(await draft.evaluate(() => new URLSearchParams(location.hash.slice(1)).get('pairing')),
    'orca://pair?code=mockDesktopOffer')
  assert.deepEqual(calls, [pair, switchAndPair])
  await noLeak()
  // First visit with a live desktop but no Web listener. Only a confirmed
  // switch may create the first frame, even with "open workspace" remembered.
  calls.length = 0
  state = { ...online, available: false }
  const previousLoads = frameLoads
  await page.reload()
  await waitForRecovery()
  assert.equal(frameLoads, previousLoads)
  await connect.click()
  await change.click()
  await draft.waitFor()
  assert.equal(await draft.evaluate(() => new URLSearchParams(location.hash.slice(1)).get('pairing')),
    'orca://pair?code=mockDesktopOffer')
  assert.equal(frameLoads, previousLoads + 1)
  assert.deepEqual(calls, [pair, switchAndPair])
  await noLeak()
  assert.deepEqual(errors, [])
})
