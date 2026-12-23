import assert from 'node:assert/strict'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'
import { returningUser } from '../fixtures/returning-user.mjs'

test('存储与卸载只在主动点击时打开向导，区分便携版、源码版和不支持的环境', { timeout: 50000 }, async t => {
  // Do not load YY's workspace middleware, even if request interception fails.
  const temp = await mkdtempDisposable(join(tmpdir(), 'yy-uninstall-settings-'))
  t.after(() => temp.remove())
  const server = await createServer({
    configFile: false, root: fileURLToPath(new URL('../../frontend/', import.meta.url)),
    cacheDir: temp.path, publicDir: false, logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false },
  })
  await server.listen()
  t.after(() => server.close())
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ serviceWorkers: 'block' })
  await returningUser(page)
  await page.addInitScript(() => localStorage.setItem('yy.plugins.disabled.v1',
    JSON.stringify(['agent', 'read', 'write', 'note', 'skills'])))
  page.setDefaultTimeout(6500)
  const errors = [], posts = []
  let info = { supported: true, portable: true }
  let result = { status: 202, json: { opened: true } }
  const opening = Promise.withResolvers()
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.pathname !== '/api/yy/uninstall') return route.fulfill({ json: { agents: [] } })
    if (request.method() === 'GET') return route.fulfill({ json: info })
    posts.push([request.method(), url.href, request.headers()['x-yy-action'], request.postData()])
    await opening.promise
    return route.fulfill(result)
  })
  await page.goto(origin)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  const selector = page.getByLabel('选择设置页面')
  const panel = page.getByRole('region', { name: '存储与卸载' })
  const select = () => selector.selectOption({ label: '存储与卸载' })
  const guide = () => selector.selectOption({ label: '入门指南' })
  const open = panel.getByRole('button', { name: '打开卸载向导' })
  await select()
  await open.waitFor()
  assert.match(await panel.innerText(), /默认保留 Orca/)
  assert.match(await panel.innerText(), /可单独卸载有 YY 安装记录的 TinyTeX/)
  assert.equal(await panel.locator('input').count(), 0)
  if (process.env.YY_TEST_SHOTS) await page.screenshot({ path: '.cache/uninstall-settings.png' })
  await open.evaluate(button => button.click())
  await guide()
  await page.locator('.yt-menu').waitFor()
  await select()
  await open.waitFor()
  assert.deepEqual(posts, [])
  await open.click()
  const pending = panel.getByRole('button', { name: '正在打开…' })
  assert.ok(await pending.isDisabled())
  opening.resolve()
  await panel.getByText(/本机向导已打开/).waitFor()
  assert.deepEqual(posts, [['POST', origin + '/api/yy/uninstall', '1', null]])

  await guide()
  info = { supported: true, portable: false }
  await page.setViewportSize({ width: 320, height: 420 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await select()
  const clean = panel.getByRole('button', { name: '打开清理向导' })
  await clean.waitFor()
  assert.match(await panel.innerText(), /保留源码/)
  assert.equal(await open.count(), 0)
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth))
  if (process.env.YY_TEST_SHOTS) await page.screenshot({ path: '.cache/uninstall-settings-source.png' })
  result = { status: 409, json: { error: '已有本机向导运行。' } }
  await clean.press('Enter')
  await panel.getByText('已有本机向导运行。').waitFor()
  assert.equal(posts.length, 2)
  assert.ok(await clean.isEnabled())
  result = { status: 202, json: { opened: false } }
  await clean.click()
  await panel.getByText(/未收到打开结果/).waitFor()

  await guide()
  info = {}
  await select()
  await panel.getByText(/无法检测/).waitFor()
  info = { supported: false, portable: false }
  await panel.getByRole('button', { name: '重新检测' }).click()
  await panel.getByText(/Windows 本机浏览器/).waitFor()
  assert.equal(await panel.getByRole('button').count(), 0)
  await page.getByRole('button', { name: '关闭设置' }).click()
  assert.equal(posts.length, 3)
  assert.deepEqual(errors, [])
})
