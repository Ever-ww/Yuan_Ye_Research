import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

test('插件管理可独立启停 Orca，重启保留草稿，确认只对原实例生效', { timeout: 60000 }, async t => {
  const server = await createServer({
    configFile: false, publicDir: false, logLevel: 'error',
    root: fileURLToPath(new URL('../../frontend/', import.meta.url)),
    // Disabling Agent loads Read. Prebundle its icons as in the app, instead of
    // making Chromium fetch thousands of separate modules during the switch.
    cacheDir: fileURLToPath(new URL('../../.cache/vite-agent-manager/', import.meta.url)),
    optimizeDeps: { noDiscovery: true, include: ['lucide'] },
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
  })
  await server.listen()
  t.after(() => server.close())
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 320, height: 600 }, colorScheme: 'dark' })
  await returningUser(page)
  page.setDefaultTimeout(12000)
  await page.route('**/api/read/providers*', route => {
    if (route.request().method() !== 'GET') return route.abort()
    return route.fulfill({ json: [
      { id: 'deepl', name: 'DeepL', kind: 'engine', configured: false, local: false, models: [], revision: 'mock', agent: '' },
    ] })
  })
  const port = server.httpServer.address().port
  const state = {
    available: true, running: true, installed: true, supported: true,
    canStop: true, instanceId: 'one', operation: null,
  }
  const calls = []
  const errors = []
  let frames = 0
  let managementChecks = 0
  let reject = false
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/api/orca/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const action = url.pathname.split('/').pop()
    if (action === 'status') {
      const { canStop, instanceId, ownedBySession, ...summary } = state
      const manage = url.searchParams.get('manage') === '1'
      if (manage) managementChecks++
      return route.fulfill({ json: manage ? state : summary })
    }
    assert.equal(request.method(), 'POST')
    assert.equal(request.headers()['x-yy-action'], '1')
    calls.push([action, request.headers()['x-yy-instance']])
    if (reject) return route.fulfill({ status: 409, json: { error: '实例已更换，请重试。' } })
    state.operation = action
    if (action !== 'start') {
      state.available = state.running = state.canStop = false
      delete state.instanceId
      delete state.ownedBySession
    }
    return route.fulfill({ status: 202, json: { ok: true } })
  })
  await page.route('http://127.0.0.1:6768/web-index.html', route => {
    frames++
    return route.fulfill({ contentType: 'text/html', body: '<textarea></textarea>' })
  })
  const dialog = page.getByRole('dialog')
  const service = dialog.getByRole('region', { name: 'Orca 后台服务' })
  const command = name => service.getByRole('button', { name, exact: true })
  const status = text => service.getByText(text, { exact: true }).waitFor()
  const open = () => page.getByRole('button', { name: '插件管理', exact: true }).click()
  const close = () => dialog.getByRole('button', { name: '关闭插件管理' }).click()
  const draft = page.frameLocator('iframe').getByRole('textbox')
  await page.goto('http://127.0.0.1:' + port)
  await page.getByRole('button', { name: '已有配对？', exact: true }).click()
  await page.getByRole('button', { name: '使用已有连接', exact: true }).click()
  await draft.fill('待保留的草稿')
  assert.equal(managementChecks, 0)
  await open()
  await status('运行中')
  await status('127.0.0.1:6768')
  assert.equal(await service.getByText(/关闭 YY 启动窗口/).count(), 0)
  await status('Orca 自带网页')
  assert.ok(await command('启动').isDisabled())
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
  await command('停止').click()
  await service.getByText(/直接结束 Orca 后台进程/).waitFor()
  assert.ok(await command('取消').evaluate(el => el === document.activeElement))
  await command('取消').click()
  await command('重启').click()
  await page.keyboard.press('Escape')
  assert.ok(await command('重启').isVisible())
  assert.deepEqual(calls, [])
  await command('重启').click()
  await command('确认重启').click()
  await status('重启中')
  await page.locator('.orca-status-title').filter({ hasText: '正在重启' }).waitFor()
  assert.ok(await command('停止').isDisabled())
  Object.assign(state, { operation: null, running: true, available: true, instanceId: 'two', canStop: true, ownedBySession: true })
  await status('运行中')
  await service.getByText(/关闭 YY 启动窗口会停止此后台/).waitFor()
  await close()
  await draft.waitFor()
  assert.equal(await draft.inputValue(), '待保留的草稿')
  assert.equal(frames, 1)
  assert.deepEqual(calls, [['restart', 'one']])

  await page.setViewportSize({ width: 1280, height: 760 })
  await page.emulateMedia({ colorScheme: 'light' })
  await open()
  await status('Orca 自带网页')
  await status('运行中')
  await command('停止').click()
  state.instanceId = 'three'
  delete state.ownedBySession
  await service.getByText('服务状态已变化，操作已取消。').waitFor()
  assert.equal(await service.getByText(/关闭 YY 启动窗口/).count(), 0)
  assert.ok(await command('确认停止').isHidden())
  assert.deepEqual(calls, [['restart', 'one']])
  reject = true
  await command('停止').click()
  await command('确认停止').click()
  await service.getByText('实例已更换，请重试。').waitFor()
  reject = false
  await command('停止').click()
  await command('确认停止').click()
  await status('停止中')
  await page.locator('.orca-status-title').filter({ hasText: '正在停止' }).waitFor()
  state.operation = null
  await status('已停止')
  await status('Orca 自带网页')
  assert.ok(await command('停止').isDisabled())
  assert.ok(await command('重启').isDisabled())
  await page.locator('.orca-status-title').filter({ hasText: 'Orca 已安装' }).waitFor()
  await dialog.getByRole('switch', { name: 'Agent' }).click()
  assert.equal(await page.locator('iframe').count(), 0)
  await command('启动').click()
  await status('启动中')
  Object.assign(state, { operation: null, running: true, available: true, canStop: false })
  await status('运行中')
  await service.getByText(/仅供连接/).waitFor()
  for (const name of ['启动', '停止', '重启']) assert.ok(await command(name).isDisabled())
  await close()
  await page.locator('.orca-service').waitFor({ state: 'detached' })
  state.available = false
  await open()
  await status('网页未就绪')
  await service.getByText(/连接本机 Orca.*切换到后台/).waitFor()
  for (const name of ['启动', '停止', '重启']) assert.ok(await command(name).isDisabled())
  await close()
  assert.deepEqual(calls, [
    ['restart', 'one'], ['stop', 'three'], ['stop', 'three'], ['start', undefined],
  ])
  assert.deepEqual(errors, [])
})
