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
    await button('打开连接页').click()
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
  // An old tab that auto-dismissed on blur must recover the local button.
  await page.addInitScript(() => sessionStorage.setItem('yy.agent.hidePairHint.v1', '1'))
  await page.goto(origin)
  await connect.waitFor()
  const manual = button('手动配对')
  const noShortcut = async () => assert.equal(await page.locator('.mode-rail').getByText('本机连接').count(), 0)
  const card = page.getByRole('region', { name: '手动配对' })
  const back = button('返回本机连接')
  const field = page.getByLabel('Pairing URL or code', { exact: true })
  const submit = button('Connect')
  const hint = page.getByRole('region', { name: '本机配对' })
  await child.locator('h1').filter({ hasText: 'Connect to Orca' }).waitFor({ state: 'attached' })
  assert.ok(await frame.isHidden())
  assert.equal(await frame.getAttribute('src'), web)
  assert.equal(await connect.getAttribute('aria-describedby'), await hint.locator('.orca-pair-copy').getAttribute('id'))
  assert.match(await hint.innerText(), /无需填写配对码[\s\S]*此浏览器可在本机执行命令/)
  assert.ok(await manual.isVisible())
  await noShortcut()
  assert.ok(await hint.evaluate(el => el.scrollWidth <= el.clientWidth))
  assert.ok(await connect.evaluate(el => {
    const rect = el.getBoundingClientRect()
    return rect.x >= 0 && rect.right <= innerWidth && rect.y >= 0 && rect.bottom <= innerHeight && rect.height >= 44
  }))

  // Neither waiting, focus moving away, nor a click outside can dismiss the only local action.
  await page.mouse.click(110, 55)
  await button('插件管理').focus()
  await page.clock.fastForward(20000)
  assert.ok(await connect.isVisible())
  await connect.focus()
  await page.keyboard.press('Tab')
  assert.ok(await manual.evaluate(el => el === document.activeElement))
  await page.keyboard.press('Enter')
  await field.waitFor()
  assert.ok(await card.getByRole('heading', { name: 'Connect to Orca' }).isVisible())
  assert.ok(await card.locator('header').getByRole('button', { name: '返回本机连接' }).isVisible())
  assert.ok(await frame.isHidden() && await connect.isHidden() && await submit.isDisabled())
  await noShortcut()
  await field.click()
  await page.clock.fastForward(9000)
  assert.ok(await back.isVisible())
  assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth))
  await field.fill('未提交的手动配对')
  await back.click()
  assert.ok(await frame.isHidden() && await connect.isVisible())
  await manual.click()
  assert.equal(await field.inputValue(), '未提交的手动配对')
  await submit.click()
  assert.match(await card.getByRole('alert').innerText(), /完整/)
  await button('清空输入').click()
  assert.equal(await field.inputValue(), '')
  assert.ok(await submit.isDisabled())
  await page.keyboard.press('Escape')
  assert.ok(await connect.evaluate(el => document.activeElement === el))
  assert.equal(webLoads, 1)
  assert.deepEqual(requests, [])

  const before = await frame.elementHandle()
  const sibling = await context.newPage()
  await sibling.goto(origin)
  const otherHint = sibling.getByRole('button', { name: '连接本机 Orca', exact: true })
  await otherHint.waitFor()
  await sibling.frameLocator('.orca-frame').locator('h1').filter({ hasText: 'Connect to Orca' }).waitFor({ state: 'attached' })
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
  // A different tab may still be unpaired. It must not lose its local action.
  assert.ok(await otherHint.isVisible())
  await sibling.close()
  await noShortcut()
  assert.ok(await back.isHidden())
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
  assert.ok(await frame.isHidden())
  assert.ok(await hint.locator('.orca-pair-card').evaluate(el => {
    const box = el.getBoundingClientRect()
    const panel = el.parentElement.getBoundingClientRect()
    return Math.abs(box.left + box.right - panel.left - panel.right) <= 2 &&
      Math.abs(box.top + box.bottom - panel.top - panel.bottom) <= 2
  }))
  await manual.click()
  assert.ok(await frame.isHidden())
  assert.ok(await card.locator('header').evaluate(el => {
    const title = el.querySelector('h2').getBoundingClientRect()
    const button = el.querySelector('button').getBoundingClientRect()
    return title.right <= button.left && title.top < button.bottom && title.bottom > button.top
  }))
  await back.click()
  rejected = true
  await connect.click()
  await page.getByText('模拟配对失败，请重试。', { exact: true }).waitFor()
  await page.mouse.move(5, 5)
  await page.clock.fastForward(9000)
  assert.ok(await connect.isVisible())
  assert.ok(await connect.isEnabled())
  assert.equal(await child.locator('textarea').inputValue(), '未提交的草稿')
  assert.equal(webLoads, 4)
  assert.deepEqual(requests, [action, action])
  await checkParent()

  await button('返回工作区').click()
  assert.equal(await child.getByRole('textbox').inputValue(), '未提交的草稿')
  assert.equal(webLoads, 4)
  const agent = page.locator('nav [data-plugin="agent"]')
  await agent.click()
  await connect.waitFor()
  assert.ok(await frame.isHidden())
  await button('返回工作区').click()
  assert.equal(await child.getByRole('textbox').inputValue(), '未提交的草稿')
  assert.equal(webLoads, 4)
  // A saved Orca grant without YY preferences (e.g. after a port change).
  await page.evaluate(() => localStorage.removeItem('yy.agent.openWorkspace.v2'))
  await page.reload()
  await connect.waitFor()
  await page.clock.fastForward(9000)
  assert.ok(await connect.isVisible())
  const existing = button('已有配对？')
  const remember = page.getByLabel('下次直接进入工作区')
  await existing.click()
  assert.ok(!await remember.isChecked())
  await button('使用已有连接').click()
  await heading('Resumed')
  await page.reload()
  await connect.waitFor()
  await existing.click()
  await remember.check()
  await button('使用已有连接').click()
  await heading('Resumed')
  await page.reload()
  await heading('Resumed')
  await noShortcut()
  assert.ok(await connect.isHidden())
  // An expired native session can be recovered without reloading Orca.
  await child.getByRole('textbox').evaluate(() => localStorage.removeItem('mock-paired'))
  await page.reload()
  await heading('Connect to Orca')
  await agent.click()
  await connect.waitFor()
  await page.reload()
  await connect.waitFor()
  assert.ok(await frame.isHidden())
  // Reproduce both versions of the old shortcut to the native blank form.
  for (const key of ['yy.agent.hidePairHint.v1', 'yy.agent.preferWorkspace.v1']) {
    await page.evaluate(k => localStorage.setItem(k, '1'), key)
    await page.reload()
    await connect.waitFor()
    await child.locator('h1').filter({ hasText: 'Connect to Orca' }).waitFor({ state: 'attached' })
    assert.ok(await frame.isHidden())
    await manual.click()
    await back.waitFor()
    await noShortcut()
    await back.click()
    await connect.waitFor()
    await page.evaluate(k => localStorage.removeItem(k), key)
  }
  await page.goto(origin + '/index.html?plugin=agent&connection=manual')
  await back.waitFor()
  assert.ok(await frame.isHidden() && await connect.isHidden())
  assert.equal(await field.inputValue(), '')
  assert.equal(new URL(page.url()).searchParams.has('connection'), false)
  assert.deepEqual(requests, [action, action])
  const mobile = Buffer.from(JSON.stringify({
    ...JSON.parse(Buffer.from(code, 'base64url').toString()), scope: 'mobile',
  })).toString('base64url')
  for (const invalid of [mobile, 'https://example.invalid', 'orca://other?code=' + code, 'bad%input']) {
    await field.fill(invalid)
    await submit.click()
    assert.ok(await card.getByRole('alert').isVisible())
    assert.ok(await frame.isHidden())
  }
  const priorLoads = webLoads
  // A pasted browser address only supplies the fragment. Never request its host.
  for (const value of ['https://example.invalid/web-index.html' + fragment, pairing, code]) {
    await field.fill(value)
    await card.getByText(/127\.0\.0\.1:6768/).waitFor()
    await submit.evaluate(el => el.click())
    assert.ok(await card.isVisible())
    await checkParent()
    if (value === code) await field.press('Enter')
    else await submit.click()
    await heading('Paired')
    assert.ok(await card.isHidden() && await connect.isHidden())
    await noShortcut()
    await showHint()
    await manual.click()
    assert.equal(await field.inputValue(), '')
  }
  assert.equal(webLoads, priorLoads + 3)
  assert.deepEqual(requests, [action, action])
  await checkParent()
})
