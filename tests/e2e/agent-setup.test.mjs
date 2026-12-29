import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

test('首次打开 Agent 时按本机状态下载、安装、启动并选择已有连接', { timeout: 60000 }, async t => {
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL('../../frontend/', import.meta.url)),
    publicDir: false,
    // Bundle icons as in the desktop build so loading the setup panel doesn't
    // require a separate browser request for every Lucide module.
    cacheDir: fileURLToPath(new URL('../../.cache/vite-agent-setup/', import.meta.url)),
    optimizeDeps: { noDiscovery: true, include: ['lucide'] },
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    logLevel: 'error',
  })
  await server.listen()
  t.after(() => server.close())
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 320, height: 640 }, colorScheme: 'dark' })
  await returningUser(page)
  page.setDefaultTimeout(10000)
  await page.route('**/api/read/providers*', route => {
    if (route.request().method() !== 'GET') return route.abort()
    return route.fulfill({ json: [
      { id: 'deepl', name: 'DeepL', kind: 'engine', configured: false, local: false, models: [], revision: 'mock', agent: '' },
    ] })
  })
  const url = 'http://127.0.0.1:' + server.httpServer.address().port
  const state = {
    installed: false, downloaded: false, running: false, available: false,
    supported: true, operation: null,
  }
  const commands = []
  const errors = []
  let frameLoads = 0
  let statusUnavailable = false
  let denied = true
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/api/orca/**', route => {
    const request = route.request()
    const action = new URL(request.url()).pathname.split('/').pop()
    if (action === 'status') {
      if (denied) return route.fulfill({ status: 503, json: { code: 'access-denied', error: '安装目录不可读。' } })
      if (statusUnavailable) return route.fulfill({ status: 503, json: { error: '本机检测服务暂时不可用。' } })
      return route.fulfill({ json: state })
    }
    assert.equal(request.method(), 'POST')
    assert.equal(request.headers()['x-yy-action'], '1')
    commands.push(action)
    if (commands.length === 1) return route.fulfill({ status: 503, json: { error: '下载失败，请稍后重试。' } })
    delete state.error
    state.operation = action
    return route.fulfill({ status: 202, json: { ok: true } })
  })
  await page.route('http://127.0.0.1:6768/web-index.html', route => {
    frameLoads++
    return route.fulfill({ contentType: 'text/html; charset=UTF-8', body: '<textarea aria-label="草稿"></textarea>' })
  })
  const button = name => page.getByRole('button', { name, exact: true })
  const heading = name => page.getByRole('heading', { name, exact: true })
  async function runAction(name, operation) {
    await Promise.all([
      page.waitForResponse(async response =>
        response.url().endsWith('/api/orca/status') && (await response.json()).operation === operation),
      button(name).click(),
    ])
    await heading('正在' + name).waitFor()
  }
  async function recheckSession() {
    const checked = page.waitForResponse('**/api/orca/status')
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await (await checked).finished()
    assert.equal(await draft.inputValue(), '测试内容')
    assert.equal(frameLoads, 1)
    assert.ok(await draft.isVisible())
  }
  const draft = page.frameLocator('iframe').getByRole('textbox', { name: '草稿' })
  await page.goto(url)
  await heading('无法检查 Orca 安装目录').waitFor()
  assert.ok(await button('下载 Orca').isHidden())
  denied = false
  state.installed = true
  await button('重新检测').click()
  await button('启动 Orca 后台').waitFor()
  await page.getByText(/不打开 Orca 窗口/).waitFor()
  await page.getByText(/关闭网页后服务继续运行，关闭 YY 启动窗口时服务会停止/).waitFor()
  assert.ok(await button('下载 Orca').isHidden())
  state.installed = false
  await button('重新检测').click()
  await button('下载 Orca').waitFor()
  assert.deepEqual(commands, [])
  assert.ok(await page.locator('.orca-panel').evaluate(el => el.scrollWidth <= el.clientWidth))
  await button('下载 Orca').click()
  await page.getByText('下载失败，请稍后重试。').waitFor()
  const official = page.getByRole('link', { name: '前往官网下载' })
  assert.equal(await official.getAttribute('href'), 'https://orca.dev/download')
  await official.evaluate(link=>link.addEventListener('click',event=>event.preventDefault(),{once:true}))
  await official.click()
  await page.getByText(/已请求打开 Orca 官网/).waitFor()
  await runAction('下载 Orca', 'download')
  assert.ok(await button('下载 Orca').isHidden())
  const progress = page.getByRole('progressbar', { name:'Orca 安装包下载进度' })
  const percent = page.locator('.orca-transfer strong')
  await progress.waitFor()
  assert.equal(await progress.getAttribute('value'), null)
  assert.equal(await progress.evaluate(el => getComputedStyle(el).appearance), 'none')
  assert.equal(await percent.textContent(), '')
  state.downloadProgress = { phase:'downloading', received:0, total:4194304 }
  await page.getByText('0 B / 4.0 MB').waitFor()
  assert.equal(await progress.getAttribute('value'), '0')
  assert.equal(await percent.textContent(), '0%')
  state.downloadProgress = { phase:'downloading', received:1048576, total:4194304 }
  await page.getByText('1.0 MB / 4.0 MB').waitFor()
  assert.equal(await percent.textContent(), '25%')
  assert.equal(await progress.getAttribute('value'), '25')
  assert.match(await progress.getAttribute('aria-valuetext'), /25%.*1\.0 MB \/ 4\.0 MB/)
  assert.ok(await page.locator('.orca-status-card').evaluate(el => el.scrollWidth <= el.clientWidth))
  state.downloadProgress = { phase:'retrying', received:1048576, total:4194304 }
  await page.getByText('正在重新连接').waitFor()
  assert.equal(await progress.getAttribute('value'), '25')
  assert.equal(await percent.textContent(), '25%')
  state.downloadProgress = { phase:'downloading', received:2097152, total:4194304 }
  await page.getByText('2.0 MB / 4.0 MB').waitFor()
  assert.equal(await progress.getAttribute('value'), '50')
  state.downloadProgress = { phase:'retrying', received:0, total:null }
  await page.getByText('正在重新连接').waitFor()
  assert.equal(await progress.getAttribute('value'), null)
  assert.equal(await percent.textContent(), '')
  state.downloadProgress = { phase:'downloading', received:2097152, total:null }
  await page.getByText('已下载 2.0 MB · 总大小未知').waitFor()
  assert.equal(await progress.getAttribute('value'), null)
  assert.equal(await percent.textContent(), '')
  delete state.downloadProgress
  Object.assign(state, { operation: null, error: '安装包下载中断，请稍后再试。' })
  await page.getByText('安装包下载中断，请稍后再试。').waitFor()
  assert.ok(await progress.isHidden())
  await runAction('下载 Orca', 'download')
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.emulateMedia({ colorScheme: 'light' })
  state.downloadProgress = { phase:'downloading', received:4194303, total:4194304 }
  await page.getByText('99%', { exact:true }).waitFor()
  state.downloadProgress = { phase:'verifying', received:4194304, total:null }
  await page.getByText('正在校验安装包签名').waitFor()
  assert.ok(await heading('Orca 安装包已下载').isVisible())
  assert.equal(await progress.getAttribute('value'), '100')
  assert.equal(await percent.textContent(), '100%')
  assert.ok(await button('安装 Orca').isHidden())
  state.downloadProgress = { phase:'verifying', received:5242880, total:5242880 }
  await page.getByText('5.0 MB / 5.0 MB').waitFor()
  assert.equal(await progress.getAttribute('value'), '100')
  delete state.downloadProgress
  Object.assign(state, { operation: null, downloaded: true })
  await runAction('安装 Orca', 'install')
  Object.assign(state, { operation: null, installed: true })
  await runAction('启动 Orca 后台', 'start')
  Object.assign(state, { operation: null, running: true })
  await heading('等待 Orca 网页服务').waitFor()
  state.available = true
  await button('连接本机 Orca').waitFor()
  await button('已有配对？').click()
  await button('使用已有连接').click()
  await draft.fill('测试内容')
  assert.deepEqual(commands, ['download', 'download', 'download', 'install', 'start'])
  statusUnavailable = true
  await recheckSession()
  statusUnavailable = false
  await recheckSession()
  assert.deepEqual(errors, [])
})
