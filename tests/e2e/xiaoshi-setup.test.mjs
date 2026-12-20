import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'

const origin = 'http://127.0.0.1:5173'
const orca = 'http://127.0.0.1:6768/web-index.html'

test('小释创建复用 Orca，后台检测去重且只有重新检测到本机 Bot 才返回论文', { timeout: 60000 }, async t => {
  // Serve a memory-only build, with no filesystem, account or network access from the test page.
  const [{ output }] = await build({
    configFile: false, logLevel: 'error', publicDir: false,
    build: {
      write: false, minify: false,
      lib: { entry: resolve(import.meta.dirname, '../../frontend/src/plugins/read/xiaoshi.ts'), formats: ['es'], fileName: 'setup' },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  })
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1440, height: 920 } })
  await returningUser(page)
  page.setDefaultTimeout(10000)
  const issues = []
  const requests = []
  let frameLoads = 0
  const posts = []
  let result = { state: 'created', pendingDisconnect: false }
  let response = { state: 'missing', agent: '', model: '', revision: '', hint: '' }
  page.on('pageerror', error => issues.push(error.message))
  await page.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() === 'GET') {
      if (url.href === origin + '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
        <meta charset="utf-8"><style>
        .yy-shell, .yy-shell * { box-sizing:border-box; font-family:Arial,sans-serif; --workspace:white; --foreground:#111; --sidebar:#fafafa; --line:#ddd; --focus:#36c; --secondary:#666; }
        ${output.filter(file => file.fileName.endsWith('.css')).map(file => file.source).join('\n')}
        </style><div class="yy-shell"><div id="reader">PDF</div></div>
        <script type="module">
          import * as bots from '/setup.js'
          window.bots = bots
          window.plugin = new AbortController()
          window.paper = new AbortController()
          window.other = new AbortController()
          window.records = []
          window.copies = []
          Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => window.copies.push(value) } })
          bots.watchXiaoshi(plugin.signal)
          bots.watchXiaoshi(paper.signal, state => records.push(state.state))
          bots.watchXiaoshi(other.signal, state => records.push('second ' + state.state))
          window.openSetup = () => { window.result = bots.openXiaoshiSetup(document.querySelector('#reader'), paper.signal) }
        </script>` })
      if (url.href === origin + '/setup.js') return route.fulfill({
        contentType: 'text/javascript', body: output.find(file => file.isEntry).code,
      })
      if (url.origin === origin && url.pathname === '/api/read/xiaoshi/options') {
        return route.fulfill({ json: {
          defaultAgent: 'codex', pendingDisconnect: false,
          agents: [
            { id: 'codex', permissions: ['ask', 'auto', 'full-access'], models: [
              { id: 'model-a', label: 'Model A', efforts: [{ id: 'high', label: 'High' }, { id: 'low', label: 'Low' }] },
            ] },
            { id: 'copilot', permissions: ['ask'], models: [] },
          ],
        } })
      }
      if (url.origin === origin && url.pathname === '/api/read/xiaoshi') {
        requests.push(url.search)
        return route.fulfill({ json: response })
      }
      if (url.href === orca) {
        frameLoads++
        return route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta charset="utf-8">
          <script>
            const notify = state => parent.postMessage({ type:'yy:xiaoshi-form', state }, '${origin}')
            window.addEventListener('message', e => {
              if (e.data.type !== 'yy:prepare-xiaoshi' || window.name !== 'yy-xiaoshi-form') return
              notify('filled')
              notify('created')
            })
            notify('ready')
          </script>` })
      }
    }
    if (url.origin === origin && request.method() === 'POST' && request.headers()['x-yy-action'] === '1' &&
        ['/api/read/xiaoshi/create', '/api/read/xiaoshi/create/disconnect'].includes(url.pathname)) {
      posts.push([url.pathname, request.postDataJSON()])
      return route.fulfill({ json: url.pathname.endsWith('disconnect') ? { pendingDisconnect: false } : result })
    }
    issues.push(request.method() + ' ' + url.pathname)
    return route.abort()
  })

  await page.goto(origin)
  await page.waitForFunction(() => window.records?.length === 2)
  assert.deepEqual(requests, [''])
  assert.deepEqual(await page.evaluate(() => records), ['missing', 'second missing'])
  assert.equal(frameLoads, 0)
  await page.evaluate(() => { other.abort(); openSetup() })
  const form = page.getByRole('dialog', { name: '创建小释' })
  const action = name => form.getByRole('button', { name, exact: true })
  const shot = async id => {
    if (process.env.YY_TEST_SHOTS) await form.screenshot({ path: '.cache/newbot-' + id + '.png' })
  }
  await action('创建').click({ trial: true })
  assert.equal(await form.getByLabel('Bot 名称').inputValue(), '小释')
  assert.match(await form.getByLabel('Bot 身份').inputValue(), /论文.*Markdown.*LaTeX/)
  assert.match(await form.getByLabel('Bot 身份').inputValue(), /文件名.*页码.*PDF 路径.*只读工具/)
  assert.equal(await form.locator('iframe').count(), 0)
  assert.equal(frameLoads, 0)
  await shot('desktop')
  await action('创建').click()
  await action('连接并创建').waitFor()
  await action('返回修改').click()
  assert.deepEqual(posts, [])
  await action('使用原生表单').click()
  const dialog = page.getByRole('dialog', { name: 'Orca 原生表单' })
  await dialog.getByText('名称和身份已填好。请确认后点击「创建」。').waitFor()
  assert.ok(await dialog.isVisible())
  assert.equal(await dialog.getByLabel('Bot 名称').inputValue(), '小释')
  const identity = await dialog.getByLabel('Bot 身份').inputValue()
  assert.match(identity, /论文.*Markdown.*LaTeX/)
  assert.match(await dialog.textContent(), /模型、推理强度和权限均可在 Orca 中自由选择/)
  assert.doesNotMatch(await dialog.textContent(), /请求批准|Low|小译/)
  assert.equal(await dialog.locator('iframe').getAttribute('referrerpolicy'), 'no-referrer')
  await dialog.getByLabel('复制名称').click()
  await dialog.getByLabel('复制身份').click()
  assert.deepEqual(await page.evaluate(() => copies), ['小释', identity])
  await page.setViewportSize({ width: 390, height: 800 })
  assert.ok(await dialog.evaluate(el => el.clientWidth >= el.scrollWidth && el.querySelector('iframe').clientHeight > 300))
  await dialog.getByRole('button', { name: '返回 Read' }).click()
  await action('取消').click()
  assert.equal(await page.evaluate(() => result), false)

  response = { ...response, state: 'unavailable', hint: '请启动 Orca' }
  await page.evaluate(() => openSetup())
  await action('使用原生表单').click()
  await dialog.getByText('请启动 Orca', { exact: true }).waitFor()
  assert.equal(frameLoads, 1)
  response = { ...response, state: 'missing', hint: '' }
  await dialog.getByRole('button', { name: '重新检测' }).click()
  await dialog.locator('iframe').waitFor()
  assert.equal(frameLoads, 2)
  response = { ...response, state: 'ready', agent: 'example', model: 'custom', revision: 'new' }
  await dialog.getByRole('button', { name: '重新检测' }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await page.evaluate(() => result), true)
  assert.deepEqual(await page.evaluate(() => records), ['missing', 'second missing', 'unavailable', 'missing', 'ready'])
  assert.equal(await page.locator('#reader').textContent(), 'PDF')

  // Creating through Read never navigates to the Orca home page and cannot
  // grant anything through DOM script dispatch, double clicks or a status poll.
  await page.evaluate(() => openSetup())
  await action('创建').click({ trial: true })
  const select = name => form.locator('select[name="' + name + '"]')
  await select('model').selectOption('model-a')
  await select('effort').selectOption('high')
  await select('permission').selectOption('auto')
  await select('agent').selectOption('copilot')
  assert.equal(await select('permission').inputValue(), '')
  assert.ok(await select('effort').isDisabled())
  await select('model').selectOption({ label: '自定义模型…' })
  await form.locator('.rs-custom input').fill('paper-b')
  await select('agent').selectOption('codex')
  await select('model').selectOption('model-a')
  await select('effort').selectOption('high')
  await select('permission').selectOption('auto')
  await form.getByLabel('Bot 身份').fill('请用中文说明公式')
  await shot('mobile')
  await action('创建').click()
  await shot('confirm')
  await action('连接并创建').evaluate(el => el.click())
  assert.deepEqual(posts, [])
  result = { state: 'created', pendingDisconnect: true }
  await action('连接并创建').click()
  await action('重试撤销临时配对').waitFor()
  assert.deepEqual(posts, [['/api/read/xiaoshi/create', {
    confirm: true, purpose: '请用中文说明公式', agent: 'codex', model: 'model-a', effort: 'high', permissionMode: 'auto',
  }]])
  assert.ok(await form.isVisible())
  await action('重试撤销临时配对').click()
  await form.waitFor({ state: 'detached' })
  assert.deepEqual(posts[1], ['/api/read/xiaoshi/create/disconnect', { confirm: true }])
  assert.equal(await page.evaluate(() => result), true)
  assert.equal(frameLoads, 2)
  response = { state: 'missing', hint: '', revision: '' }
  result = { state: 'unknown', pendingDisconnect: false }
  await page.evaluate(() => openSetup())
  await action('创建').click()
  await action('连接并创建').click()
  await form.getByText(/未能确认创建结果/).waitFor()
  await action('重新检测').click()
  await action('重新检测').click({ trial: true })
  assert.deepEqual(posts[2], ['/api/read/xiaoshi/create', { confirm: true, purpose: identity, agent: 'codex' }])
  assert.equal(posts.length, 3)
  assert.equal(frameLoads, 2)
  await action('取消').click()

  const start = requests.length
  await page.evaluate(async () => {
    await Promise.all([bots.refreshXiaoshi(), bots.refreshXiaoshi()])
    paper.abort()
    plugin.abort()
  })
  assert.equal(requests.length, start + 1)
  assert.ok(requests.slice(1).every(search => search === '?refresh=true'))
  assert.deepEqual(issues, [])
})
