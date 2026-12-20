import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer, preview } from 'vite'

test('Read 设置用插头独立连接或断开小释和小译，取消不授权，重开不重复连接', {
  timeout: 75000,
}, async t => {
  const data = mkdtempSync(join(tmpdir(), 'yy-read-bot-settings-'))
  let server, browser
  t.after(async () => {
    await browser?.close()
    await server?.close()
    rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  const host = '127.0.0.1'
  if (process.env.YY_TEST_PREVIEW) server = await preview({ preview: { host, port: 0 } })
  else {
    server = await createServer({ server: { host, hmr: false }, cacheDir: join(data, 'vite'), logLevel: 'error' })
    // Bind an ephemeral port even when Vite would interpret 0 as its default port.
    server.httpServer.listen(0, host)
    await once(server.httpServer, 'listening')
  }
  const origin = 'http://' + host + ':' + server.httpServer.address().port
  browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  const page = await browser.newPage({ serviceWorkers: 'block' })
  await returningUser(page)
  page.setDefaultTimeout(10000)
  const errors = [], actions = []
  const live = { xiaoshi: false, orca: false }
  const translator = {
    id: 'orca', name: 'Orca · 小译', kind: 'llm', agent: 'codex', models: ['translator-model'],
    configured: true, local: false, revision: 't1', origin: 'default', proxyMode: null, botMode: 'native',
  }
  const assistant = {
    state: 'ready', hint: '', model: 'reader-model', agent: 'codex', revision: 'q1', paperContext: true,
  }
  page.on('pageerror', error => errors.push(error.message))
  // Mock every API. No real pairing, model call, file or provider configuration is needed.
  await page.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url()), path = url.pathname, method = request.method()
    const json = body => route.fulfill({ json: body })
    if (url.origin === origin) {
      if (method === 'GET') {
        if (!path.startsWith('/api/')) return route.continue()
        if (path === '/api/skills/library/bot-skills') return json({
          translate: { state: 'ready', skills: ['translate-native'], agentOnly: [], conflicts: [], unknown: [] },
          explain: { state: assistant.state, skills: ['explain-native'], agentOnly: [], conflicts: [], unknown: [] },
        })
        if (path === '/api/skills/library/bot-bindings') {
          const bot = url.searchParams.get('bot')
          if (['translate', 'explain'].includes(bot))
            return json({ items: [{ name: bot + '-shared', version: 'b'.repeat(64), available: true }] })
        }
        if (path === '/api/orca/status') return json({ available: false })
        if (path === '/api/read/providers' || path === '/api/read/settings') return json([translator])
        if (path === '/api/read/xiaoshi') return json(assistant)
        if (path === '/api/read/xiaoshi/options') return json({
          defaultAgent: 'codex', pendingDisconnect: false,
          agents: [{ id: 'codex', permissions: ['ask', 'auto'], models: [] }],
        })
      }
      if (method === 'POST' && path === '/api/orca/diagnostics') {
        return json({ desktop: { installed: true }, profile: 'local-default', agents: [] })
      }
      const id = path.match(/^\/api\/read\/(xiaoshi|orca)\/live$/)?.[1]
      if (id && (method === 'GET' || method === 'POST')) {
        if (method === 'POST') {
          const body = request.postDataJSON()
          actions.push([id, body])
          live[id] = body.connect
        }
        return json({ connected: live[id] })
      }
    }
    errors.push(method + ' ' + path)
    return route.abort()
  })

  const button = (root, name) => root.getByRole('button', { name, exact: true })
  const dialog = page.locator('#yy-settings')
  const ask = dialog.locator('details[data-provider=xiaoshi]')
  const translate = dialog.locator('details[data-provider=orca]')
  async function openSettings() {
    await button(page, '设置').click()
    await dialog.getByLabel('选择设置页面').selectOption({ label: 'Read' })
    await ask.locator('summary').click()
    await ask.getByText(/reader-model/).waitFor()
    await translate.locator('summary').click()
    await translate.getByText(/translator-model/).waitFor()
  }
  const plug = (row, isLive) => row.locator('.rs-actions').getByRole('button', {
    name: (isLive ? '断开' : '连接') + (row === ask ? '实时问答' : '实时译文'),
    exact: true, pressed: isLive,
  })
  async function checkMode(row, isLive) {
    const current = plug(row, isLive)
    await current.waitFor()
    assert.ok(await current.locator('svg').isVisible())
    assert.equal(await current.innerText(), '')
    assert.equal(await row.getByRole('button', { name: /^(连接|断开)实时(问答|译文)$/ }).count(), 1)
    assert.equal(await row.getByRole('button', { name: /^(普通|实时)模式$/ }).count(), 0)
  }
  async function connect(row, name, cancel = false) {
    const requests = actions.length
    await plug(row, false).click()
    const prompt = page.getByRole('dialog', { name, exact: true })
    await prompt.waitFor()
    assert.match(await prompt.textContent(), /在本机运行命令/)
    assert.equal(actions.length, requests)
    await button(prompt, cancel ? '取消' : '确认连接').click()
    await prompt.waitFor({ state: 'hidden' })
    await checkMode(row, !cancel)
    assert.equal(actions.length, cancel ? requests : requests + 1)
  }

  await page.goto(origin)
  await openSettings()
  await checkMode(ask, false)
  await checkMode(translate, false)
  for (const [row, bot, other] of [[ask, 'explain', 'translate'], [translate, 'translate', 'explain']]) {
    const skills = row.locator('.yy-bot-skills[data-bot=' + bot + ']')
    await skills.getByText('已启用技能', { exact: true }).waitFor()
    await skills.getByText(bot + '-native', { exact: true }).waitFor()
    await skills.getByText(bot + '-shared', { exact: true }).waitFor()
    assert.ok(!(await skills.textContent()).includes(other + '-'))
  }
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 800 })
    await page.emulateMedia({ colorScheme: width === 768 ? 'dark' : 'light' })
    for (const row of [ask, translate]) {
      assert.ok(await row.evaluate(el => el.scrollWidth <= el.clientWidth))
    }
    if (process.env.YY_TEST_SHOTS) {
      await ask.locator('summary').evaluate(el => el.scrollIntoView({ block: 'start' }))
      await dialog.screenshot({ path: '.cache/read-modes-' + width + '.png' })
    }
  }
  assert.deepEqual(actions, [])
  await plug(ask, false).focus()
  await page.keyboard.press('Enter')
  const consent = page.getByRole('dialog', { name: '连接实时问答' })
  await consent.waitFor()
  await page.keyboard.press('Escape')
  await consent.waitFor({ state: 'hidden' })
  assert.ok(await dialog.isVisible())
  assert.deepEqual(actions, [])
  await connect(ask, '连接实时问答', true)
  await connect(ask, '连接实时问答')
  await checkMode(translate, false)
  await connect(translate, '连接实时译文')
  await checkMode(ask, true)
  await button(dialog, '关闭设置').click()
  await openSettings()
  await checkMode(ask, true)
  await checkMode(translate, true)
  await plug(ask, true).click()
  await checkMode(ask, false)
  await checkMode(translate, true)

  // A status refresh must update the displayed Bot without changing the other channel.
  Object.assign(assistant, { state: 'unavailable', hint: '暂时无法访问小释。', model: '', revision: '' })
  await button(ask, '重新检测').click()
  await ask.getByText(assistant.hint).waitFor()
  const askSkills = ask.locator('.yy-bot-skills[data-bot=explain]')
  await askSkills.getByText('暂时无法读取', { exact: true }).waitFor()
  assert.equal(await askSkills.getByText('explain-native').count(), 0)
  await askSkills.getByText('explain-shared', { exact: true }).waitFor()
  assert.equal(await ask.getByText(/reader-model/).count(), 0)
  assert.equal(await ask.getByRole('button', { name: /^(连接|断开)实时问答$/ }).count(), 0)
  Object.assign(assistant, { state: 'missing', hint: '尚未创建小释。' })
  await button(ask, '重新检测').click()
  await button(ask, '创建小释').click()
  const creation = page.getByRole('dialog', { name: '创建小释', exact: true })
  await creation.getByLabel('Bot 名称').waitFor()
  assert.equal(await creation.getByLabel('Bot 名称').inputValue(), '小释')
  await button(creation, '返回 Read').click()
  await creation.waitFor({ state: 'hidden' })
  await checkMode(translate, true)
  Object.assign(assistant, { state: 'ready', hint: '', model: 'updated-model', revision: 'q2' })
  await button(ask, '重新检测').click()
  await ask.getByText(/updated-model/).waitFor()
  await askSkills.getByText('explain-native', { exact: true }).waitFor()
  await connect(ask, '连接实时问答')
  await plug(translate, true).click()
  await checkMode(translate, false)
  await checkMode(ask, true)
  await button(dialog, '关闭设置').click()
  assert.deepEqual(actions, [
    ['xiaoshi', { connect: true }], ['orca', { connect: true }], ['xiaoshi', { connect: false }],
    ['xiaoshi', { connect: true }], ['orca', { connect: false }],
  ])
  assert.deepEqual(errors, [])
})
