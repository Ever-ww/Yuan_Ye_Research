import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer as httpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'
import { samplePDF } from '../fixtures/sample-pdf.mjs'

const python = resolve(import.meta.dirname, '../../.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')

test('Read 配置跳转、密钥更新、外发授权、固定与清除、本机模型检测和小译自动启用', {
  timeout: 100000, skip: !existsSync(python) && '运行 npm run setup:read 后验收',
}, async t => {
  const data = mkdtempSync(join(tmpdir(), 'yy-read-settings-'))
  for (const key of Object.keys(process.env)) if (key.startsWith('YY_READ_')) delete process.env[key]
  process.env.YY_READ_DATA = data
  process.env.YY_READ_PORT = '0'
  process.env.YY_READ_ORCA_DISABLED = '1'
  let browser, vite
  const samples = []
  const upstream = httpServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'demo' }] }))
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    const last = body.messages.at(-1)
    assert.equal(last.role, 'user')
    assert.match(last.content, /Translate only the current JSON passage/)
    assert.ok(body.messages[0].content.includes(last.content.split('\n')[0]))
    samples.push(JSON.parse(last.content.split('\n').at(-1)).passage)
    res.end(JSON.stringify({ message: { content: '研究论文' } }))
  }).listen(0, '127.0.0.1')
  t.after(async () => {
    await browser?.close()
    await vite?.close()
    upstream.closeAllConnections()
    upstream.close()
    rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  await once(upstream, 'listening')
  vite = await createServer({
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    cacheDir: join(data, 'vite'), logLevel: 'error',
  })
  await vite.listen()
  browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  const page = await browser.newPage({ viewport: { width: 1366, height: 860 } })
  await returningUser(page)
  page.setDefaultTimeout(15000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const translated = []
  const liveMethods = []
  await page.route('**/api/read/orca/live', route => {
    liveMethods.push(route.request().method())
    return route.fulfill({ json: { connected: false } })
  })
  await page.route('**/api/orca/status*', route => route.fulfill({ json: { available: false } }))
  await page.route('**/api/orca/diagnostics', route => route.fulfill({ json: {
    desktop: { installed: true, version: '1.4.305' }, profile: 'local-default',
    agents: [{ id: 'codex', name: 'Codex', status: 'found', source: 'path' }],
  } }))
  await page.route('**/api/read/translate*', route => {
    translated.push(route.request().postDataJSON())
    return route.fulfill({ json: { text: '译文示例' } })
  })
  // Keep the Bot and its conversations entirely inside this test.
  const bot = {
    id: 'orca', name: 'Orca · 小译', kind: 'llm', agent: 'claude', models: ['default'],
    local: false, configured: false, revision: 'bot-0', origin: 'default', proxyMode: null,
    botMode: 'unavailable', botHint: '尚未启动本机 Orca。',
  }
  const botRequests = []
  // The isolated Read server must never probe a real Orca workspace or skill library.
  await page.route('**/api/skills/library/**', route => {
    const request = route.request(), url = new URL(request.url())
    if (request.method() === 'GET') {
      if (url.pathname === '/api/skills/library/bot-skills') {
        const empty = { skills: [], agentOnly: [], conflicts: [], unknown: [] }
        return route.fulfill({ json: {
          translate: { ...empty, state: bot.botMode === 'native' ? 'ready' : 'missing' },
          explain: { ...empty, state: 'missing' },
        } })
      }
      if (url.pathname === '/api/skills/library/bot-bindings' && ['translate', 'explain'].includes(url.searchParams.get('bot')))
        return route.fulfill({ json: { items: [] } })
    }
    errors.push(request.method() + ' ' + url.pathname)
    return route.abort()
  })
  let probes = 0
  const localRead = Promise.withResolvers(), lateProbe = Promise.withResolvers()
  let firstSettings = true
  for (const path of ['settings', 'settings?cached=true', 'providers', 'providers?cached=true']) {
    await page.route('**/api/read/' + path, async route => {
      const response = await route.fetch()
      const items = await response.json()
      let translator = bot
      if (firstSettings && path === 'settings?cached=true') {
        await localRead.promise
        translator = {...bot, needsProbe:true}
      } else if (firstSettings && path === 'settings') {
        await lateProbe.promise
        firstSettings = false
      }
      await route.fulfill({ response, json: items.map(item => item.id === 'orca' ? translator : item) })
    })
  }
  await page.route('**/api/read/providers/orca/*', route => {
    const action = route.request().url().split('/').pop()
    const data = route.request().postDataJSON()
    if (action === 'save' && !Object.keys(data).length) {
      probes++
      return route.fulfill({ json: bot })
    }
    botRequests.push([action, data])
    if (action === 'test') return route.fulfill({ json: { text: '研究论文' } })
    if (action !== 'save') return route.abort()
    assert.deepEqual(Object.keys(data), ['revision'])
    bot.configured = true
    bot.botMode = bot.botMode === 'unavailable' ? 'builtin' : 'native'
    bot.botHint = ''
    bot.revision = 'bot-' + botRequests.length
    return route.fulfill({ json: bot })
  })
  await page.goto('http://127.0.0.1:' + vite.httpServer.address().port)
  const click = name => page.getByRole('button', { name, exact: true }).click()
  const service = page.getByLabel('翻译服务', { exact: true })
  const settings = page.getByRole('dialog', { name: 'YY 设置 Read' })
  const google = settings.locator('details[data-provider=google]')
  const orca = settings.locator('details[data-provider=orca]')
  const key = google.locator('input[name=key]')
  const proxy = row => row.getByLabel('代理方式', { exact: true })
  await click('设置')
  const dialog = page.locator('#yy-settings')
  const header = dialog.locator('.settings-header')
  const content = dialog.locator('.settings-content')
  const selector = dialog.getByLabel('选择设置页面')
  const openOrcaSettings = async () => {
    await click('设置')
    if (await selector.inputValue() !== 'read') await selector.selectOption({ label: 'Read' })
    await orca.locator('summary').click()
  }
  const checkNativeToolbar = async () => {
    const panel = page.locator('.read-paper:visible .read-translation')
    await panel.locator('.rt-note').waitFor({ state: 'hidden' })
    assert.equal(await panel.getByRole('button', { name: '管理配置' }).count(), 0)
    const plug = panel.locator(':scope > header .rt-live').getByRole('button', {
      name: '连接实时译文', exact: true, pressed: false,
    })
    await plug.waitFor()
    assert.ok(await plug.locator('svg').isVisible())
    assert.equal(await panel.getByRole('button', { name: /^(普通|实时)模式$/ }).count(), 0)
    assert.equal(await panel.locator('.rt-options .rt-live').count(), 0)
  }
  await dialog.getByText('Codex', { exact: true }).waitFor()
  const agentSize = await dialog.boundingBox()
  const headerPosition = await header.boundingBox()
  await selector.selectOption({ label: 'Read' })
  await google.locator('summary').waitFor()
  assert.equal(await settings.locator('details').count(), 14)
  assert.deepEqual(await settings.locator('h3').allTextContents(), ['文献库','Orca 助手','翻译引擎','大语言模型'])
  await google.locator('.rs-state').getByText('读取中…').waitFor()
  assert.equal(await google.locator('input, select').count(), 0)
  assert.deepEqual(await dialog.boundingBox(), agentSize)
  const scholarRead = Promise.withResolvers()
  const scholar = settings.locator('[data-guide="read.easyscholar"]')
  await page.route('**/api/read/easyscholar/settings', async route => {
    await scholarRead.promise
    await route.continue()
  }, {times:1})
  await scholar.locator('summary').click()
  await scholar.getByText('正在读取配置…').waitFor()
  await google.locator('summary').click()
  await google.getByRole('link', {name:'启用 Cloud Translation API'}).waitFor()
  const firstRow = await google.elementHandle()
  localRead.resolve()
  await key.waitFor()
  await orca.locator('.rs-state').getByText('正在检测…').waitFor()
  await key.fill('pending-test')
  lateProbe.resolve()
  await orca.locator('.rs-state').getByText('暂不可用').waitFor()
  assert.equal(await firstRow.evaluate(row => row.isConnected && row.open), true)
  assert.equal(await key.inputValue(), 'pending-test')
  assert.ok(await key.evaluate(el => document.activeElement === el))
  await key.scrollIntoViewIfNeeded()
  scholarRead.resolve()
  await scholar.locator('.rs-state').getByText('未配置').waitFor()
  assert.ok(await key.evaluate(el => {
    const rect = el.getBoundingClientRect(), parent = el.closest('.settings-content').getBoundingClientRect()
    return document.activeElement === el && rect.top >= parent.top && rect.bottom <= parent.bottom
  }), '慢速评级配置不能把用户滚回上一个表单')
  await key.clear()
  assert.equal(await proxy(google).inputValue(), 'system')
  assert.equal(await settings.locator('select[name=proxyMode]').count(), 11)
  assert.equal(await orca.locator('input, select').count(), 0)
  assert.deepEqual(await dialog.boundingBox(), agentSize)
  await content.hover()
  await page.mouse.wheel(0, 1000)
  await page.waitForFunction(() => document.querySelector('#yy-settings .settings-content').scrollTop > 0)
  assert.deepEqual(await header.boundingBox(), headerPosition)
  assert.equal(await dialog.evaluate(el => el.scrollTop), 0)
  await selector.selectOption({ label: 'Agent' })
  await dialog.getByText('Codex', { exact: true }).waitFor()
  assert.deepEqual(await dialog.boundingBox(), agentSize)
  assert.equal(await content.evaluate(el => el.scrollTop), 0)
  await click('关闭设置')
  await click('Read')
  assert.equal(await page.locator('.rt-create-bot').count(), 0)
  await page.getByText('还没有文献', { exact: true }).waitFor()
  await page.locator('.rl-library input[type=file]').setInputFiles({
    name: 'Sample.pdf', mimeType: 'application/pdf', buffer: samplePDF('Reading'),
  })
  await page.getByRole('option', { name: 'Sample.pdf' }).dblclick()
  await service.locator('option[value=google]').waitFor({ state: 'attached' })
  const names = () => service.locator('option').allTextContents()
  const engines = ['LibreTranslate', 'DeepL', 'Google 翻译', '微软翻译', '百度翻译', '腾讯翻译', '有道翻译', '火山翻译']
  assert.deepEqual(await names(), engines.map(name => name + ' · 未配置'))
  await click('大语言模型')
  assert.deepEqual(await names(), ['Ollama', 'OpenAI 兼容', 'Claude', 'Orca · 小译'].map(name => name + ' · 未配置'))
  await click('翻译引擎')
  await service.selectOption('google')
  const passage = page.locator('.textLayer').getByText('Research on sparse', { exact: true }).first()
  async function selectPassage() {
    await passage.evaluate(span => {
      const range = document.createRange()
      range.selectNodeContents(span)
      window.getSelection().removeAllRanges()
      window.getSelection().addRange(range)
    })
    await page.locator('.rt-input').getByText('Research on sparse').waitFor()
  }
  await selectPassage()
  await click('去配置')
  await key.waitFor()
  await proxy(google).selectOption('direct')
  const links = await settings.locator('details').evaluateAll(rows => rows.map(row => {
    const link = row.querySelector('a')
    const control = row.querySelector(['orca', 'xiaoshi'].includes(row.dataset.provider) ? '.rs-primary' : 'input, select')
    return link?.href.startsWith('https://') && link.target === '_blank' && link.rel.includes('noopener') &&
      !!(link.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING)
  }))
  assert.deepEqual(links, Array(14).fill(true))
  assert.equal(await settings.locator('[data-guide="read.easyscholar"] a').first().getAttribute('href'),
    'https://www.easyscholar.cc/console/user/open')
  assert.equal(await key.getAttribute('type'), 'password')
  if (process.env.YY_TEST_SHOTS) await page.screenshot({ path: '.cache/read-settings-form.png' })
  const save = async value => {
    await key.fill(value)
    await google.getByRole('button', { name: '保存' }).click()
    await google.getByText(/已保存，阅读器/).waitFor()
    assert.equal(await key.inputValue(), '')
    assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('fixture-key')), false)
    await click('关闭设置')
  }
  await save('fixture-key')
  assert.equal(await service.inputValue(), 'google')
  assert.equal((await names())[0], 'Google 翻译')
  assert.equal(translated.length, 0)
  await click('翻译当前选段')
  await click('允许并翻译')
  await page.getByText('译文示例').waitFor()
  assert.equal(translated[0].text, 'Research on sparse')
  assert.ok(translated[0].revision)
  await click('固定译文')
  await click('管理配置')
  assert.equal(await proxy(google).inputValue(), 'direct')
  await save('fixture-key-2')
  await page.getByText('译文示例').waitFor()
  await click('取消固定')
  await service.selectOption('deepl')
  await service.selectOption('google')
  await page.getByRole('button', { name: '允许并翻译' }).waitFor()
  assert.equal(translated.length, 1)
  await click('管理配置')
  const baidu = settings.locator('details[data-provider=baidu]')
  await baidu.locator('summary').click()
  assert.equal(await proxy(baidu).inputValue(), 'direct')
  await baidu.locator('input[name=appId]').fill('123456789')
  await baidu.locator('input[name=key]').fill('fixture-key')
  await proxy(baidu).selectOption('system')
  await baidu.getByRole('button', { name: '保存' }).click()
  await baidu.getByText(/已保存，阅读器/).waitFor()
  assert.equal(await proxy(baidu).inputValue(), 'system')
  assert.equal(await proxy(google).inputValue(), 'direct')
  await proxy(baidu).selectOption('direct')
  const saveRoute = page.waitForRequest('**/api/read/providers/baidu/save')
  await baidu.getByRole('button', { name: '保存' }).click()
  const updated = (await saveRoute).postDataJSON()
  assert.equal(updated.proxyMode, 'direct')
  assert.ok(!('key' in updated))
  await baidu.getByText(/已保存，阅读器/).waitFor()
  assert.deepEqual((await names()).slice(0, 3), ['Google 翻译', '百度翻译', 'LibreTranslate · 未配置'])
  assert.equal(await service.inputValue(), 'google')
  await google.getByRole('button', { name: '清除配置' }).click()
  await google.getByRole('button', { name: '确认清除' }).click()
  await google.getByText(/已清除本机/).waitFor()
  const ollama = settings.locator('details[data-provider=ollama]')
  await ollama.locator('summary').click()
  const address = ollama.locator('input[name=url]')
  assert.ok(await proxy(ollama).isDisabled())
  assert.equal(await proxy(ollama).inputValue(), 'direct')
  await address.fill('https://example.invalid')
  assert.ok(await proxy(ollama).isEnabled())
  assert.equal(await proxy(ollama).inputValue(), 'system')
  await ollama.locator('input[name=url]').fill('http://127.0.0.1:' + upstream.address().port)
  assert.ok(await proxy(ollama).isDisabled())
  assert.equal(await proxy(ollama).inputValue(), 'direct')
  await click('检测模型')
  await ollama.getByText(/检测到 1 个模型/).waitFor()
  assert.equal(await ollama.locator('input[name=models]').inputValue(), 'demo')
  await ollama.getByRole('button', { name: '测试连接' }).click()
  await ollama.getByText(/连接成功.*研究论文/).waitFor()
  assert.deepEqual(samples, ['Research paper'])
  const claude = settings.locator('details[data-provider=claude]')
  await claude.locator('summary').click()
  await claude.locator('input[name=key]').fill('fixture-key')
  await claude.locator('input[name=models]').fill('demo')
  await claude.getByRole('button', { name: '保存' }).click()
  await claude.getByText(/已保存，阅读器/).waitFor()
  await click('关闭设置')
  assert.deepEqual(await names(), ['百度翻译', ...engines.filter(name => name !== '百度翻译').map(name => name + ' · 未配置')])
  assert.equal(await service.inputValue(), 'google')
  await click('大语言模型')
  assert.deepEqual(await names(), ['Claude', 'Ollama · 未配置', 'OpenAI 兼容 · 未配置', 'Orca · 小译 · 未配置'])
  await click('翻译引擎')
  assert.equal((await names())[0], '百度翻译')
  assert.equal(await service.inputValue(), 'google')
  assert.equal(translated.length, 1)

  await click('大语言模型')
  await service.selectOption('orca')
  const model = page.locator('select[aria-label="翻译模型"]')
  assert.ok(await model.isHidden())
  await click('去配置')
  const testBot = orca.getByRole('button', { name: '测试连接' })
  await testBot.waitFor()
  assert.ok(await testBot.isDisabled())
  await orca.getByText('尚未启动本机 Orca。').waitFor()
  await orca.getByText(/推理强度固定为 Low/).waitFor()
  await orca.getByText(/在论文翻译栏选择.*创建 Bot/).waitFor()
  assert.equal(await orca.getByRole('button').count(), 2)
  assert.equal(await orca.getByRole('link', { name: 'Orca Bot 使用指南' }).getAttribute('href'), 'https://orca.dev/docs/bots')
  assert.equal(botRequests.length, 0)
  await orca.getByRole('button', { name: '重新检测' }).click()
  await orca.getByText(/已启用 YY 内置小译.*文件夹工作区/).waitFor()
  assert.equal(await orca.locator('input, select').count(), 0)
  await orca.getByText(/Agent Claude.*跟随 Orca 默认模型/).waitFor()
  assert.ok(await testBot.isEnabled())
  await testBot.click()
  await orca.getByText(/连接成功.*研究论文/).waitFor()
  await click('关闭设置')
  assert.equal(await service.inputValue(), 'orca')
  assert.ok(await model.isHidden())
  await click('翻译当前选段')
  await page.locator('.rt-message').getByText(/小译.*保留对话记录.*计费/).waitFor()
  await page.locator('.rt-message').getByText(/Agent Claude.*跟随 Orca 默认模型/).waitFor()
  assert.equal(translated.length, 1)
  await click('允许并翻译')
  await page.getByText('译文示例').waitFor()
  assert.equal(await page.locator('dialog.rt-live-confirm').count(), 0)
  assert.deepEqual([...new Set(liveMethods)], ['GET'])
  const paperId = (await page.locator('.read-paper:visible').getAttribute('id')).slice('read-page-'.length)
  assert.match(translated[1].contextId, /^[0-9a-f]{32}$/)
  assert.deepEqual(translated[1], {
    paperId, contextId: translated[1].contextId,
    provider: 'orca', revision: 'bot-1', model: 'default', text: 'Research on sparse', source: 'auto', target: 'zh',
  })
  await click('管理配置')
  await orca.getByRole('button', { name: '重新检测' }).click()
  await orca.getByText(/已识别 Orca 中的「小译」/).waitFor()
  const skills = orca.locator('.yy-bot-skills[data-bot=translate]')
  await skills.getByText('已启用技能', { exact: true }).waitFor()
  await skills.getByText('未启用', { exact: true }).waitFor()
  await click('关闭设置')
  await checkNativeToolbar()
  await click('翻译当前选段')
  await page.locator('.rt-message').getByText(/当前选段.*Orca 原生 Bot.*小译/).waitFor()
  await page.getByRole('button', { name: '允许并翻译' }).waitFor()
  await click('关闭 Sample.pdf')
  await page.getByRole('option', { name: 'Sample.pdf' }).dblclick()
  await service.locator('option[value=orca]').waitFor({ state: 'attached' })
  assert.equal(await service.inputValue(), 'orca')
  await service.selectOption('claude')
  assert.ok(await model.isVisible())
  await page.getByRole('button', { name: '管理配置' }).waitFor()
  await openOrcaSettings()
  await orca.getByRole('button', { name: '重新检测' }).click()
  await orca.getByText('小译已就绪。').waitFor()
  await click('关闭设置')
  assert.equal(await service.inputValue(), 'claude')
  // A frontend update must not silently use the old backend's CLI connector.
  delete bot.botMode
  bot.name = 'Orca'
  await click('关闭 Sample.pdf')
  // Simulate a new frontend session connecting to a legacy backend.
  await page.reload()
  await click('Read')
  await page.getByRole('option', { name: 'Sample.pdf' }).dblclick()
  await service.locator('option[value=claude]').waitFor({ state: 'attached' })
  assert.equal(await service.inputValue(), 'claude')
  await service.selectOption('orca')
  await selectPassage()
  await page.locator('.rt-message').getByText(/后台尚未支持小译/).waitFor()
  await click('去配置')
  await orca.getByText(/后台尚未支持小译/).waitFor()
  assert.equal(await orca.getByRole('button').count(), 0)
  await click('关闭设置')
  // After an Orca restart, a new status read also updates an open paper.
  Object.assign(bot, { botMode: 'native', name: 'Orca · 小译', revision: 'bot-5' })
  await click('去配置')
  await orca.getByText(/已识别 Orca 中的「小译」/).waitFor()
  await click('关闭设置')
  await checkNativeToolbar()
  await click('翻译当前选段')
  await page.getByRole('button', { name: '允许并翻译' }).waitFor()
  assert.deepEqual(botRequests, [
    ['save', { revision: 'bot-0' }], ['test', { revision: 'bot-1' }],
    ['save', { revision: 'bot-1' }], ['save', { revision: 'bot-3' }],
  ])
  assert.equal(translated.length, 2)
  // A new Agent or model must revoke consent, even if the revision is unchanged.
  await click('允许并翻译')
  await page.getByText('译文示例').waitFor()
  assert.equal(translated.length, 3)
  bot.agent = 'gemini'
  await openOrcaSettings()
  await orca.getByText(/Agent Gemini.*跟随「小译」Bot 的默认模型/).waitFor()
  await click('关闭设置')
  await click('翻译当前选段')
  await page.locator('.rt-message').getByText(/原生 Bot.*Agent Gemini.*跟随「小译」Bot 的默认模型/).waitFor()
  assert.equal(translated.length, 3)
  await click('允许并翻译')
  await page.getByText('译文示例').waitFor()
  assert.equal(translated.length, 4)
  bot.models = ['demo-' + 'a'.repeat(120)]
  await openOrcaSettings()
  await orca.getByText('Agent Gemini · 模型 ' + bot.models[0]).waitFor()
  assert.ok(await orca.evaluate(el => el.scrollWidth <= el.clientWidth))
  assert.equal(await orca.locator('input, select').count(), 0)
  await orca.getByText(/翻译模型跟随该 Bot/).waitFor()
  await click('关闭设置')
  await click('翻译当前选段')
  await page.locator('.rt-message').getByText('Agent Gemini · 模型 ' + bot.models[0]).waitFor()
  assert.ok(await page.locator('.rt-message').evaluate(el => el.parentElement.scrollWidth <= el.parentElement.clientWidth))
  assert.ok(await model.isHidden())
  assert.equal(translated.length, 4)
  await click('允许并翻译')
  await page.getByText('译文示例').waitFor()
  assert.notEqual(translated[4].contextId, translated[1].contextId)
  assert.match(translated[2].contextId, /^[0-9a-f]{32}$/)
  assert.deepEqual(translated[4], {
    paperId, contextId: translated[2].contextId,
    provider: 'orca', revision: 'bot-5', model: bot.models[0], text: 'Research on sparse', source: 'auto', target: 'zh',
  })

  // An old server can still report a saved override. Never send to a hidden alternative.
  Object.assign(bot, {
    agentOverride: 'claude', agentOptions: [{ id: 'claude', model: 'old-model' }],
  })
  await openOrcaSettings()
  await orca.getByText(/旧版 Read 后台.*重启 YY/).waitFor()
  assert.equal(await orca.locator('input, select, button').count(), 0)
  await click('关闭设置')
  await page.locator('.rt-message').getByText(/旧版 Read 后台/).waitFor()
  assert.equal(await page.getByRole('button', { name: '选择 Agent' }).count(), 0)
  assert.equal(translated.length, 5)

  // Unavailable defaults never offer an override, even with legacy candidates.
  Object.assign(bot, {
    configured: false, revision: 'offline', botMode: 'unavailable', botHint: '默认 Agent 不可用。', agentOverride: '',
  })
  await click('去配置')
  await orca.getByText('默认 Agent 不可用。').waitFor()
  assert.equal(await orca.locator('input, select').count(), 0)
  assert.ok(await testBot.isDisabled())
  // The model is changed in Orca, then Read rechecks with only the revision.
  Object.assign(bot, { botMode: 'native', agent: 'claude', models: ['fixture-model'] })
  await orca.getByRole('button', { name: '重新检测' }).click()
  await orca.getByText(/Agent Claude.*fixture-model/).waitFor()
  assert.ok(await testBot.isEnabled())
  await click('关闭设置')
  await checkNativeToolbar()
  assert.equal(await page.getByRole('button', { name: '选择 Agent' }).count(), 0)
  assert.ok(await model.isHidden())
  assert.equal(await service.inputValue(), 'orca')
  assert.equal(await page.locator('.rt-input').textContent(), 'Research on sparse')
  await click('翻译当前选段')
  await page.locator('.rt-message').getByText(/Agent Claude.*fixture-model/).waitFor()
  assert.equal(translated.length, 5)
  await click('允许并翻译')
  await page.getByText('译文示例').waitFor()
  assert.equal(translated[5].model, 'fixture-model')

  // Changes to Orca require new consent without exposing an independent model picker.
  Object.assign(bot, { agent: 'gemini', models: ['default'] })
  await openOrcaSettings()
  await orca.getByText(/Agent Gemini.*跟随「小译」Bot 的默认模型/).waitFor()
  assert.equal(await orca.locator('input, select').count(), 0)
  await click('关闭设置')
  assert.equal(await service.inputValue(), 'orca')
  await click('翻译当前选段')
  await page.locator('.rt-message').getByText(/原生 Bot.*Agent Gemini/).waitFor()
  await page.getByRole('button', { name: '允许并翻译' }).waitFor()
  assert.equal(translated.length, 6)
  assert.deepEqual(botRequests.slice(4), [['save', { revision: 'offline' }]])
  // The native site is a separately hosted application. Never pair or touch a real Bot.
  assert.equal(await page.locator('.rt-create-bot').count(), 0)
  assert.equal(probes, 0)
  const creationRequests = []
  let compatible = false
  await page.route('**/api/read/xiaoyi/options', route => route.fulfill({ json: {
    defaultAgent: 'codex', pendingDisconnect: false, agents: compatible ? [
      { id: 'codex', permissions: ['ask'], models: [
        { id: 'quick', label: 'Quick', efforts: [{ id: 'low', label: 'Low' }] },
        { id: 'faster', label: 'Faster', efforts: [{ id: 'low', label: 'Low' }] },
      ] },
    ] : [],
  } }))
  await page.route('**/api/read/xiaoyi/create', route => {
    creationRequests.push(route.request().postDataJSON())
    Object.assign(bot, { botMode: 'native', revision: 'created', agent: 'codex', models: ['faster'] })
    return route.fulfill({ json: { state: 'created', pendingDisconnect: false } })
  })
  Object.assign(bot, { botMode: 'builtin', revision: 'new-builtin' })
  await openOrcaSettings()
  await orca.getByText(/已启用 YY 内置小译/).waitFor()
  await click('关闭设置')
  await page.getByRole('button', { name: '管理配置' }).waitFor()
  const setup = page.getByRole('dialog', { name: '创建小译' })
  await click('创建 Bot')
  await setup.getByText(/未找到同时支持 Low/).waitFor()
  assert.ok(await setup.getByRole('button', { name: '创建', exact: true }).isDisabled())
  assert.equal(await setup.getByLabel('Bot 名称').inputValue(), '小译')
  assert.match(await setup.getByLabel('Bot 身份').inputValue(), /仅翻译当次指定的原文/)
  assert.equal(await setup.locator('iframe').count(), 0)
  assert.ok(await setup.locator('.rs-native').isHidden())
  assert.equal(creationRequests.length, 0)
  assert.equal(await page.locator('.rt-input').textContent(), 'Research on sparse')
  await click('返回 Read')
  await setup.waitFor({ state: 'hidden' })
  assert.equal(translated.length, 6)
  await click('翻译当前选段')
  await click('允许并翻译')
  await page.getByText('译文示例').waitFor()
  await click('固定译文')
  compatible = true
  await click('创建 Bot')
  const selectedModel = setup.locator('select[name=model]')
  await selectedModel.selectOption('faster')
  const locked = async (field, expected) => {
    const select = setup.locator('select[name=' + field + ']')
    assert.equal(await select.inputValue(), expected)
    assert.ok(await select.isDisabled())
    assert.equal(await select.locator('option').count(), 1)
  }
  await locked('effort', 'low')
  await locked('permission', 'ask')
  assert.equal(await selectedModel.locator('option').count(), 2)
  assert.ok(await setup.evaluate(el => el.clientWidth >= el.scrollWidth))
  await page.setViewportSize({ width: 390, height: 800 })
  assert.ok(await setup.evaluate(el => el.clientWidth >= el.scrollWidth))
  await page.setViewportSize({ width: 1366, height: 860 })
  await setup.getByRole('button', { name: '创建', exact: true }).click()
  await setup.getByText(/本次配对可在本机运行命令/).waitFor()
  assert.equal(creationRequests.length, 0)
  const purpose = await setup.getByLabel('Bot 身份').inputValue()
  await setup.getByRole('button', { name: '连接并创建' }).click()
  await setup.waitFor({ state: 'hidden' })
  assert.deepEqual(creationRequests, [{
    confirm: true, purpose, agent: 'codex', model: 'faster', effort: 'low', permissionMode: 'ask',
  }])
  assert.ok(probes >= 1)
  await checkNativeToolbar()
  assert.equal(await page.locator('.rt-create-bot').count(), 0)
  assert.equal(await page.locator('.rt-input').textContent(), 'Research on sparse')
  assert.equal(await page.locator('.rt-output').textContent(), '译文示例')
  await click('取消固定')
  await page.getByLabel('目标语言', { exact: true }).selectOption('ja')
  await page.locator('.rt-message').getByText(/当前选段.*Orca 原生 Bot/).waitFor()
  assert.equal(translated.length, 7)
  const permissionHint = '在 Orca 左侧右键「小译」→「Bot 设置…」→「智能体」下的「权限」，选择「请求批准」，再点「重新检测」。'
  Object.assign(bot, { botMode: 'unavailable', configured: false, botHint: permissionHint, revision: 'permission' })
  await page.route('**/api/read/providers/orca/save', route =>
    route.fulfill({ status: 409, json: { detail: permissionHint } }))
  await openOrcaSettings()
  await orca.getByText(permissionHint).waitFor()
  assert.ok(await page.locator('.rt-live').isHidden())
  assert.deepEqual([...new Set(liveMethods)], ['GET'])
  await orca.getByRole('button', { name: '重新检测' }).click()
  await page.waitForFunction(() => !document.querySelector('[data-provider=orca] fieldset').disabled)
  assert.equal(await orca.getByText(permissionHint).count(), 1)
  assert.doesNotMatch(await orca.textContent(), /设为询问|权限询问|新建 Bot/)
  await click('关闭设置')
  await page.locator('.rt-note').getByRole('button', { name: '去配置' }).waitFor()
  assert.ok(await page.locator('.rt-live').isHidden())
  assert.deepEqual(errors, [])
})
