import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build, preview } from 'vite'

const web = 'http://127.0.0.1:6768/web-index.html'
const deviceToken = 'a'.repeat(48)
const code = Buffer.from(JSON.stringify({
  v: 2, scope: 'runtime', endpoint: 'ws://127.0.0.1:6768',
  deviceToken, publicKeyB64: Buffer.alloc(32, 1).toString('base64'),
})).toString('base64url')
const pairing = 'orca://pair?code=' + code
const fragment = '#pairing=' + encodeURIComponent(pairing)
const expectedDigest = createHash('sha256').update(fragment).digest('hex')

// Emulate only Orca's initial document load. Updating the hash of an existing
// document must not pass this test. Only the mock origin remembers the grant.
const mockWeb = `<h1></h1><textarea></textarea><script>
  (async () => {
    const heading = document.querySelector('h1')
    if (!location.hash) {
      heading.textContent = localStorage.getItem('mock-paired') ? 'Resumed' : 'Connect to Orca'
      return
    }
    const bytes = new TextEncoder().encode(location.hash)
    history.replaceState(null, '', location.pathname)
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
    if (hex !== '${expectedDigest}') throw Error('Unexpected pairing fragment')
    localStorage.setItem('mock-paired', 'yes')
    heading.textContent = 'Paired'
  })()
</script>`

test('本机配对仅由显式操作触发，隔离授权信息、复用已有授权并保留失败时的原页面', { timeout: 75000 }, async t => {
  // No workspace middleware, Windows adapter or live Orca API is loaded.
  // A preview build also excludes the Vite dev client's HMR WebSockets.
  const outDir = await mkdtemp(join(tmpdir(), 'yy-agent-pair-'))
  t.after(() => rm(outDir, { recursive: true, force: true }))
  const config = {
    configFile: false, publicDir: false, logLevel: 'error',
    root: fileURLToPath(new URL('../../frontend/', import.meta.url)),
    build: { outDir, emptyOutDir: false },
    preview: { host: '127.0.0.1', port: 0 },
  }
  await build(config)
  const server = await preview(config)
  t.after(() => server.close())
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const context = await browser.newContext({
    viewport: { width: 320, height: 568 }, colorScheme: 'dark', serviceWorkers: 'block',
  })
  const issues = []
  const requests = []
  const gate = Promise.withResolvers()
  let webLoads = 0
  let rejected = false
  function check(value, where) {
    if (value.includes(code) || value.includes(deviceToken)) issues.push(where)
  }

  await context.routeWebSocket('**/*', ws => {
    check(ws.url(), 'WebSocket request')
    issues.push('unexpected websocket')
    return ws.close()
  })
  await context.route('**/*', async route => {
    const req = route.request()
    const url = new URL(req.url())
    check([req.url(), req.postData(), JSON.stringify(req.headers())].join(' '), 'HTTP request')
    if (req.method() === 'GET' && req.url() === web) {
      webLoads++
      return route.fulfill({ contentType: 'text/html', body: mockWeb })
    }
    if (url.origin === origin) {
      if (/^\/api\/yy\/services\/(read|write|note|skills)$/.test(url.pathname) && req.method() === 'GET') {
        return route.fulfill({ json: { state: 'idle', busy: false, live: false } })
      }
      if (url.pathname === '/api/read/xiaoshi' && req.method() === 'GET') {
        return route.fulfill({ json: { state: 'unavailable', hint: '离线', revision: '', agent: '', model: '' } })
      }
      if (url.pathname === '/api/read/providers' && req.method() === 'GET') {
        return route.fulfill({ json: [
          { id: 'deepl', name: 'DeepL', kind: 'engine', configured: false, local: false, models: [], revision: 'mock', agent: '' },
        ] })
      }
      if (url.pathname === '/api/orca/status' && req.method() === 'GET') {
        return route.fulfill({ json: {
          available: true, running: true, installed: true, supported: true, operation: null,
          canStop: true, instanceId: 'mock-instance',
        } })
      }
      if (url.pathname === '/api/orca/pair') {
        requests.push([req.method(), req.headers().origin, req.headers()['x-yy-action'], url.search])
        if (rejected) return route.fulfill({ status: 409, json: { error: '模拟配对失败，请重试。' } })
        await gate.promise
        return route.fulfill({ json: { ok: true, pairing }, headers: { 'Cache-Control': 'no-store' } })
      }
      if (!url.pathname.startsWith('/api/') && req.method() === 'GET') return route.continue()
    }
    issues.push('unexpected request ' + req.method())
    return route.abort()
  })

  const page = await context.newPage()
  await returningUser(page)
  page.setDefaultTimeout(12000)
  page.on('console', entry => check(entry.text(), 'console'))
  page.on('pageerror', () => issues.push('unhandled browser error'))
  const button = name => page.getByRole('button', { name, exact: true })
  const connect = button('连接本机 Orca')
  const frame = page.locator('iframe.orca-frame')
  const child = frame.contentFrame()
  const heading = name => child.getByRole('heading', { name, exact: true }).waitFor()
  const showHint = async () => {
    await button('插件管理').click()
    await button('显示配对提示').click()
    const close = button('关闭插件管理')
    if (await close.isVisible()) await close.click()
    await connect.waitFor()
  }
  const checkParent = async () => {
    const state = await page.evaluate(() => JSON.stringify([
      document.documentElement.outerHTML, location.href, history.state, document.cookie,
      localStorage, sessionStorage, performance.getEntriesByType('resource').map(r => r.name),
    ]))
    check(state, 'YY document or browser storage')
    const storage = await context.storageState({ indexedDB: true })
    check(JSON.stringify(storage), 'persistent browser storage')
    assert.equal(await page.evaluate(() => localStorage.getItem('mock-paired')), null)
    assert.deepEqual(issues, [])
  }

  await page.clock.install()
  await page.goto(origin)
  await heading('Connect to Orca')
  await connect.waitFor()
  assert.equal(await frame.getAttribute('src'), web)
  const hint = page.getByRole('region', { name: '本机配对' })
  assert.match(await hint.locator('strong').innerText(), /换了浏览器[\s\S]*无需填写下方表单/)
  assert.equal(await connect.getAttribute('aria-describedby'), await hint.locator('.orca-pair-copy').getAttribute('id'))
  assert.match(await hint.innerText(), /允许此浏览器在本机执行命令/)
  assert.ok(await hint.evaluate(el => el.scrollWidth <= el.clientWidth))
  assert.ok(await connect.evaluate(el => {
    const rect = el.getBoundingClientRect()
    return rect.x >= 0 && rect.right <= innerWidth && rect.y >= 0 && rect.bottom <= innerHeight &&
      rect.height >= 44 && rect.bottom <= document.querySelector('.orca-frame').getBoundingClientRect().top
  }))
  // No YY action or cross-origin status message is required for a native
  // session. Let the person read, hover or tab to the action without a race.
  await connect.hover()
  await page.clock.fastForward(9000)
  assert.ok(await connect.isVisible())
  await connect.focus()
  await page.mouse.move(5, 5)
  await page.clock.fastForward(9000)
  assert.ok(await connect.isVisible())
  await page.getByRole('button', { name: '插件管理', exact: true }).focus()
  await page.clock.fastForward(9000)
  await connect.waitFor({ state: 'hidden' })
  assert.equal(await page.evaluate(() => localStorage.getItem('yy.agent.hidePairHint.v1')), null)
  await showHint()
  await page.mouse.move(5, 5)
  await page.clock.fastForward(9000)
  assert.ok(await connect.isVisible(), '从插件管理主动恢复的配对提示不再自动超时')
  await child.getByRole('textbox').click()
  await connect.waitFor({ state: 'hidden', timeout: 2500 })
  assert.equal(await page.evaluate(() => localStorage.getItem('yy.agent.hidePairHint.v1')), null)
  await showHint()
  await connect.focus()
  await page.keyboard.press('Tab')
  assert.ok(await button('隐藏配对提示').evaluate(el => el === document.activeElement))
  await page.keyboard.press('Enter')
  await connect.waitFor({ state: 'hidden' })
  await showHint()
  assert.equal(webLoads, 1)
  assert.deepEqual(requests, [])

  const before = await frame.elementHandle()
  const sibling = await context.newPage()
  await sibling.goto(origin)
  const otherHint = sibling.getByRole('button', { name: '连接本机 Orca', exact: true })
  await otherHint.waitFor()
  await sibling.frameLocator('.orca-frame').getByRole('heading', { name: 'Connect to Orca' }).waitFor()
  await otherHint.focus()
  await page.bringToFront()
  const action = ['POST', origin, '1', '']
  const pending = page.waitForRequest(origin + '/api/orca/pair')
  try {
    await connect.click()
    await pending
    await page.clock.fastForward(9000)
    assert.ok(await button('正在连接…').isVisible())
    assert.ok(await button('正在连接…').isDisabled())
    assert.ok(await hint.getByRole('status').isVisible())
    assert.match(await hint.innerText(), /已等待 \d+ 秒/)
    assert.ok(await hint.evaluate(el => el.scrollWidth <= el.clientWidth))
    // A second activation while the first POST is pending must not mint a second link.
    await page.keyboard.press('Enter')
  } finally {
    gate.resolve()
  }
  await heading('Paired')
  await otherHint.waitFor({ state: 'hidden', timeout: 3000 })
  await sibling.close()
  assert.ok(await before.evaluate(el => !el.isConnected))
  assert.equal(webLoads, 3)
  assert.deepEqual(requests, [action])
  await connect.waitFor({ state: 'hidden' })
  await checkParent()

  await page.reload()
  await heading('Resumed')
  assert.equal(webLoads, 4)
  assert.ok(await connect.isHidden())
  assert.deepEqual(requests, [action])
  await checkParent()

  await page.setViewportSize({ width: 1280, height: 720 })
  await page.emulateMedia({ colorScheme: 'light' })
  await child.getByRole('textbox').fill('未提交的草稿')
  await showHint()
  assert.ok(await hint.evaluate(el => {
    const copy = el.querySelector('.orca-pair-copy').getBoundingClientRect()
    const button = el.querySelector('.orca-pair-action').getBoundingClientRect()
    const panel = el.getBoundingClientRect()
    return button.left >= copy.right && button.left - copy.right <= 32 &&
      Math.abs((copy.left + button.right) - (panel.left + panel.right)) <= 2
  }))
  rejected = true
  await connect.click()
  await page.getByText('模拟配对失败，请重试。', { exact: true }).waitFor()
  await page.mouse.move(5, 5)
  await page.clock.fastForward(9000)
  assert.ok(await connect.isVisible())
  assert.ok(await connect.isEnabled())
  assert.equal(await child.getByRole('textbox').inputValue(), '未提交的草稿')
  assert.equal(webLoads, 4)
  assert.deepEqual(requests, [action, action])
  await checkParent()

  // A saved Orca grant without YY preferences (e.g. after a port change).
  await page.reload()
  await heading('Resumed')
  await connect.waitFor()
  await page.clock.fastForward(9000)
  await connect.waitFor({ state: 'hidden' })
  await page.reload()
  await heading('Resumed')
  assert.ok(await connect.isHidden())
  assert.deepEqual(requests, [action, action])
})
