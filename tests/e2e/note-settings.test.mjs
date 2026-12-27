import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build } from 'vite'

test('小记创建须确认，MCP 默认连接，自动化按选择保存，标题栏与设置同步且保留草稿', {
  timeout: 60000,
}, async t => {
  // Build the real shell in memory. Every request, including the notebook iframe,
  // is intercepted before it can reach a user's local workspace or model.
  const { output } = await build({
    root: fileURLToPath(new URL('../../frontend/', import.meta.url)),
    configFile: false, publicDir: false, logLevel: 'error', build: { write: false, minify: false },
  })
  const files = new Map(output.map(file => ['/' + file.fileName, file]))
  const mime = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png' }
  const origin = 'http://127.0.0.1:5173'
  const link = origin + '/index.html?plugin=note&panel=xiaoji'
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1440, height: 860 }, serviceWorkers: 'block' })
  await returningUser(page)
  page.setDefaultTimeout(9000)
  await page.addInitScript(() => {
    if (window !== top || localStorage.getItem('yy.plugins.disabled.v1')) return
    localStorage.setItem('yy.plugins.disabled.v1', JSON.stringify(['read', 'write']))
    localStorage.setItem('yy.note.assistant.layout.v1', JSON.stringify({ collapsed: true, width: 400 }))
  })
  const errors = [], creates = [], disconnects = [], mcpActions = []
  const automationActions = []
  let legacy = false, automationChecks = 0
  const automation = {
    initialized: false, bot: 'ready', papers: true,
    paper: { state: 'idle', completed: 0, revision: 0 },
    diary: { state: 'ready', enabled: false, loaded: false, time: '22:00' },
  }
  let mcpState = 'disconnected', mcpHint, mcpChecks = 0, failMcp = false, noteRunning = true
  let holdMcp
  let idle = false, paused = false
  let model = 'demo', frames = 0, available = true, pendingDisconnect = false
  const models = () => [{ id: model, label: model, efforts: [{ id: 'low', label: 'Low' }] }]
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url())
    const json = data => route.fulfill({ json: data })
    if (req.method() === 'GET' && url.href === 'http://127.0.0.1:6772/') {
      frames++
      return route.fulfill({ contentType: 'text/html', body: '<textarea aria-label="NoteDiscovery"></textarea>' +
        '<script>onmessage = event => { if (event.data?.type === "yy:note:refresh") document.body.dataset.refresh = "yes" }</script>' })
    }
    if (req.method() === 'GET' && url.href === 'http://127.0.0.1:6768/web-index.html') {
      return route.fulfill({ contentType: 'text/html', body: '<p>Orca</p>' })
    }
    // Opening settings from Agent runs its read-only command diagnostics.
    if (req.method() === 'POST' && url.href === origin + '/api/orca/diagnostics') {
      return json({ desktop: { installed: true }, profile: 'local-default', agents: [] })
    }
    if (idle && req.method() === 'POST' && url.href === origin + '/api/yy/services/note') {
      assert.deepEqual(req.postDataJSON(), { action: 'start' })
      idle = false
      return json({ state: 'running', address: '127.0.0.1:6772' })
    }
    if (req.method() === 'POST' && url.origin === origin && url.pathname.startsWith('/api/note/agent/')) {
      if (req.headers()['x-yy-action'] !== '1') errors.push('missing same-origin guard')
      if (url.pathname === '/api/note/agent/automation') {
        const body = req.postDataJSON()
        automationActions.push(body)
        if (body.action === 'save') {
          automation.initialized = true
          automation.papers = body.papers
          if (automation.diary.state === 'ready') Object.assign(automation.diary, {
            enabled: body.enabled, loaded: body.enabled, time: body.time,
          })
        }
        if (body.action === 'run') automation.diary.running = true
        if (body.action === 'retry') automation.paper.state = 'running'
        return json(automation)
      }
      if (url.pathname === '/api/note/agent/mcp') {
        const body = req.postDataJSON()
        mcpActions.push(body)
        if (holdMcp) await holdMcp.promise
        if (failMcp) return route.fulfill({ status: 409, json: { hint: '请先等待小记完成当前任务。' } })
        mcpState = body.action === 'connect' ? 'connected' : 'disconnected'
        return json({ state: mcpState })
      }
      if (url.pathname === '/api/note/agent/options') return json({
        defaultAgent: 'codex', pendingDisconnect,
        agents: [{ id: 'codex', models: models(), permissions: ['ask'] }],
      })
      if (url.pathname === '/api/note/agent/create') {
        creates.push(req.postDataJSON())
        pendingDisconnect = true
        return json({ state: 'created', pendingDisconnect })
      }
      if (url.pathname === '/api/note/agent/create/disconnect') {
        disconnects.push(req.postDataJSON())
        pendingDisconnect = false
        return json({ pendingDisconnect })
      }
    }
    if (url.origin === origin && req.method() === 'GET') {
      if (url.pathname === '/api/skills/library/bot-skills') {
        const state = !available ? 'unavailable' : creates.length ? 'ready' : 'missing'
        return json({ note: {
          state, skills: state === 'ready' ? ['NoteDiscovery-markdown', 'yy-agent-diary', 'extra-native'] : [],
          agentOnly: [], conflicts: [], unknown: [],
        } })
      }
      if (url.pathname === '/api/skills/library/bot-bindings' && url.searchParams.get('bot') === 'note')
        return json({ items: [{ name: 'extra-shared', version: 'a'.repeat(64), available: true }] })
      if (url.pathname === '/api/yy/services/note' && idle) return json({ state: 'idle' })
      if (url.pathname === '/api/yy/services/note') return json(noteRunning
        ? { state: 'running', address: '127.0.0.1:6772' } : { state: 'stopped' })
      if (['/api/yy/services/read', '/api/yy/services/write', '/api/yy/services/skills'].includes(url.pathname))
        return json({ state: 'stopped' })
      if (url.pathname === '/api/note/agent') return json({ messages: [], busy: false })
      if (url.pathname === '/api/note/agent/automation/activity') return json(automation.paper)
      if (url.pathname === '/api/note/agent/automation') {
        automationChecks++
        if (!creates.length) return json({
          ...automation, bot: 'missing', papers: false, diary: { ...automation.diary, state: 'missing' },
        })
        if (!available) return json({ ...automation, bot: 'unavailable' })
        if (legacy === 'without-bot') return json({ ...automation, bot: undefined })
        return json(legacy ? { messages: [], busy: false } : automation)
      }
      if (url.pathname === '/api/note/agent/mcp') {
        mcpChecks++
        return json({ state: mcpState, hint: mcpHint })
      }
      if (url.pathname === '/api/note/agent/catalog' && paused)
        return json({ state: 'unavailable', hint: '小记已暂停', models: [] })
      if (url.pathname === '/api/note/agent/catalog') return json({
        purpose: '笔记助手', pendingDisconnect,
        state: !available ? 'unavailable' : creates.length ? 'ready' : 'missing',
        hint: available ? '' : 'Orca 未运行',
        ...(available && creates.length ? {
          markdown: { state: 'connected' },
          agent: 'codex', model, effort: 'low', models: models(),
          agents: [{ id: 'codex', model, effort: 'low', models: models() }],
        } : { models: [], agents: [] }),
      })
      if (url.pathname === '/api/orca/status') return json({ available, supported: true, running: available, installed: true })
      const file = files.get(url.pathname === '/' ? '/index.html' : url.pathname)
      if (file) return route.fulfill({
        contentType: mime[file.fileName.split('.').at(-1)] || 'application/octet-stream',
        body: file.type === 'chunk' ? file.code : Buffer.from(file.source),
      })
    }
    errors.push(req.method() + ' ' + url.pathname)
    return route.abort()
  })

  const mode = name => page.getByRole('navigation').getByRole('button', { name, exact: true })
  const input = page.getByRole('textbox', { name: '给小记发消息' })
  const editor = page.frameLocator('.yy-note-frame').getByRole('textbox', { name: 'NoteDiscovery' })
  const chat = page.locator('.yn-chat')
  const harness = chat.getByRole('combobox', { name: 'Harness', exact: true })
  const chatModel = chat.getByRole('combobox', { name: '模型', exact: true })
  const dialog = page.locator('#yy-settings')
  const settings = page.getByRole('button', { name: '设置', exact: true })
  const selector = dialog.getByLabel('选择设置页面')
  const button = name => dialog.getByRole('button', { name, exact: true })
  const mcp = dialog.getByRole('region', { name: 'Note MCP' })
  const skills = dialog.locator('.yy-bot-skills[data-bot=note]')
  const diaryLoaded = skills.getByText('yy-agent-diary · 已加载', { exact: true })
  const headerMcp = chat.locator('.yn-plug + .yn-mcp-toggle')
  const calendar = chat.locator('.yn-mcp-toggle + .yn-automation-button')
  const auto = page.getByRole('dialog', { name: '小记自动化', exact: true })
  const action = name => auto.getByRole('button', { name, exact: true })
  const papers = auto.getByRole('switch', { name: 'Read 新论文摘要' })
  const diary = auto.getByRole('switch', { name: 'Orca 每日总结' })
  const time = auto.getByLabel('每日总结时间')
  const toggle = dialog.getByRole('switch', { name: '显示小记' })
  const create = chat.getByRole('button', { name: '创建小记', exact: true })
  const form = page.getByRole('dialog', { name: '创建小记', exact: true })
  const formButton = name => form.getByRole('button', { name, exact: true })
  const noteShortcut = section => page.locator('#app').evaluate((app, section) => {
    app.dispatchEvent(new CustomEvent('yy:open-settings', { bubbles: true, detail: { id: 'note', section } }))
  }, section)
  await page.goto(link)
  await input.waitFor()
  assert.equal(await mode('Note').getAttribute('aria-current'), 'page')
  assert.equal((await chat.boundingBox()).width, 400)
  await editor.fill('保留原始笔记')
  await create.waitFor()
  assert.equal(await chat.getByText('本地笔记库').count(), 0)
  assert.ok(!await harness.isVisible() || await harness.isDisabled())
  await input.fill('保留小记草稿')
  await input.press('Enter')
  assert.equal(await input.inputValue(), '保留小记草稿')
  assert.equal(await chat.getByRole('button', { name: /总结当前笔记|整理 Wiki/ }).count(), 0)
  const send = chat.getByRole('button', { name: '发送', exact: true })
  assert.ok(!(await send.isVisible()) || await send.isDisabled())
  await create.click()
  assert.equal(await form.getByLabel('Bot 名称').inputValue(), '小记')
  assert.equal(await form.getByLabel('Bot 身份').inputValue(), '笔记助手')
  await formButton('取消').click()
  await form.waitFor({ state: 'hidden' })
  assert.equal(creates.length, 0)
  // Read requests the same form through the shell. Opening or cancelling it
  // cannot grant a pairing, change the active plugin, or submit a new Bot.
  paused = true
  await noteShortcut('create-xiaoji')
  await dialog.getByText('小记已暂停', { exact: true }).waitFor()
  assert.equal(await form.count(), 0)
  assert.equal(await button('创建小记').isVisible(), false)
  await button('关闭设置').click()
  paused = false
  idle = true
  await noteShortcut('create-xiaoji')
  await form.waitFor()
  assert.equal(idle, false)
  assert.equal(await form.getByLabel('Bot 名称').inputValue(), '小记')
  await formButton('取消').click()
  await form.waitFor({ state: 'hidden' })
  await button('重新检测').click()
  await dialog.getByText('未创建', { exact: true }).waitFor()
  assert.equal(await form.count(), 0)
  assert.equal(creates.length, 0)
  assert.equal(disconnects.length, 0)
  await button('关闭设置').click()
  assert.equal(await input.inputValue(), '保留小记草稿')
  await settings.click()
  assert.equal(await selector.locator('option:checked').textContent(), 'Note')
  await dialog.getByText('Orca · 小记', { exact: true }).waitFor()
  await dialog.getByText('未创建', { exact: true }).waitFor()
  assert.equal(await dialog.getByText('NoteDiscovery-markdown · 已加载').count(), 0)
  assert.equal(await mcp.count(), 0)
  assert.equal(mcpChecks, 0)
  assert.equal(await headerMcp.isVisible(), false)
  assert.equal(automationChecks, 0)
  await button('小记自动化').click()
  await auto.getByText(/创建后默认订阅 Read 新论文。若需整理此前导入的论文，请在 Read 文献库开启自动补全/).waitFor()
  assert.equal(await papers.getAttribute('aria-checked'), 'false')
  for (const control of [papers, diary, time, action('保存')]) assert.ok(await control.isDisabled())
  assert.equal(await auto.getByText(/\/日记/).count(), 0)
  assert.equal(await action('核对并重试').isVisible(), false)
  assert.equal(await action('立即补记').isVisible(), false)
  await action('取消').click()
  await auto.waitFor({ state: 'hidden' })
  assert.equal(automationChecks, 1)
  assert.deepEqual(automationActions, [])
  await button('创建小记').click()
  await form.locator('select[name=model]').selectOption('demo')
  await form.locator('select[name=effort]').selectOption('low')
  await form.locator('select[name=permission]').selectOption('ask')
  await formButton('创建').click()
  await formButton('连接并创建').waitFor()
  await formButton('返回修改').click()
  await formButton('创建').click()
  assert.equal(creates.length, 0)
  await formButton('连接并创建').click()
  await formButton('重试撤销临时配对').waitFor()
  assert.deepEqual(creates, [{
    confirm: true, purpose: '笔记助手', agent: 'codex', model: 'demo', effort: 'low', permissionMode: 'ask',
  }])
  assert.equal(disconnects.length, 0)
  assert.equal(mcpActions.length, 0)
  assert.equal(automationChecks, 1)
  assert.equal(await calendar.isVisible(), false)
  await formButton('重试撤销临时配对').click()
  await form.waitFor({ state: 'hidden' })
  assert.deepEqual(disconnects, [{ confirm: true }])
  await dialog.getByText('Orca 原生 Bot', { exact: true }).waitFor()
  await dialog.getByText('NoteDiscovery-markdown · 已加载', { exact: true }).waitFor()
  await skills.getByText('已启用技能', { exact: true }).waitFor()
  await skills.getByText('extra-native', { exact: true }).waitFor()
  await skills.getByText('extra-shared', { exact: true }).waitFor()
  // The native directory can still contain managed skills. Only their verified state counts.
  assert.equal(await skills.getByText('NoteDiscovery-markdown', { exact: true }).count(), 0)
  assert.equal(await skills.getByText('yy-agent-diary', { exact: true }).count(), 0)
  assert.equal(await diaryLoaded.count(), 0)
  await dialog.getByText(/demo/).waitFor()
  await mcp.getByText('已连接', { exact: true }).waitFor()
  assert.deepEqual(mcpActions, [{ action: 'connect', confirm: true }])
  assert.equal(await headerMcp.getAttribute('aria-pressed'), 'true')
  await button('小记自动化').click()
  await papers.waitFor()
  assert.equal(await papers.getAttribute('aria-checked'), 'true')
  assert.equal(await diary.getAttribute('aria-checked'), 'false')
  assert.equal(await time.isDisabled(), true)
  assert.ok(await auto.getByText(/关闭后会卸载技能，保留已有日记/).isVisible())
  assert.equal(await auto.getByText(/\/日记/).count(), 0)
  assert.ok(await auto.getByText(/全部聊天，包括项目和 Bot/).isVisible())
  assert.ok(await auto.getByText(/可能产生费用/).isVisible())
  await page.setViewportSize({ width: 320, height: 480 })
  assert.ok(await auto.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth))
  await page.setViewportSize({ width: 1440, height: 860 })
  await page.keyboard.press('Escape')
  await auto.waitFor({ state: 'hidden' })
  assert.ok(await dialog.isVisible())
  assert.deepEqual(automationActions, [])
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 860 })
    assert.ok(await mcp.evaluate(el => el.scrollWidth <= el.clientWidth), 'Note MCP 不应横向溢出')
  }
  await button('断开 MCP').click()
  await mcp.getByText('未连接', { exact: true }).waitFor()
  assert.equal(await headerMcp.getAttribute('aria-pressed'), 'false')
  await button('连接 MCP').focus()
  await page.keyboard.press('Enter')
  await mcp.getByText('已连接', { exact: true }).waitFor()
  assert.deepEqual(mcpActions.map(a => a.action), ['connect', 'disconnect', 'connect'])
  await button('关闭流式输出').click()
  await button('开启流式输出').waitFor()
  await button('关闭设置').click()
  await create.waitFor({ state: 'hidden' })
  const welcome = chat.getByRole('button', { name: '设置自动化', exact: true })
  await welcome.waitFor()
  assert.ok(await chat.getByText(/小记已订阅 Read 新论文，将生成论文笔记和引用。开启每日总结后，小记会加载日记技能/).isVisible())
  await chat.getByRole('button', { name: '稍后', exact: true }).click()
  assert.deepEqual(automationActions, [])
  await calendar.click()
  await auto.getByText(/在「引用」中保存可引用的证据/).waitFor()
  await auto.getByText(/每篇论文的引用汇总在一份同名笔记里/).waitFor()
  await auto.getByText(/论文或聊天内容将发送给小记使用的模型，可能产生费用/).waitFor()
  await diary.click()
  assert.ok(await auto.getByText(/保存后，小记会自动加载日记技能/).isVisible())
  assert.equal(await auto.getByText(/\/日记/).count(), 0)
  await time.fill('21:45')
  await action('保存').click()
  await auto.waitFor({ state: 'hidden' })
  assert.deepEqual(automationActions, [{ action: 'save', confirm: true, papers: true, enabled: true, time: '21:45' }])
  await calendar.click()
  await auto.getByText(/已加载日记技能。输入 \/日记/).waitFor()
  await action('立即补记').click()
  await action('正在补记…').waitFor()
  assert.ok(await action('正在补记…').isDisabled())
  assert.deepEqual(automationActions.at(-1), { action: 'run', confirm: true })
  automation.diary.running = false
  automation.paper.state = 'blocked'
  await action('重新检测').click()
  await auto.getByText(/如需审批/).waitFor()
  await action('核对并重试').click()
  await auto.getByText(/正在整理论文/).waitFor()
  assert.deepEqual(automationActions.at(-1), { action: 'retry', confirm: true })
  await action('取消').click()
  await auto.waitFor({ state: 'hidden' })
  assert.equal(await calendar.getAttribute('data-activity'), 'running')
  assert.equal(await welcome.isVisible(), false)
  await chat.getByRole('button', { name: '开启流式输出', exact: true }).click()
  holdMcp = Promise.withResolvers()
  await chat.getByRole('button', { name: '断开 MCP', exact: true }).click()
  await chat.getByRole('button', { name: '正在断开 MCP' }).waitFor()
  assert.ok(await headerMcp.isDisabled())
  assert.ok(await send.isDisabled())
  await input.press('Enter')
  assert.equal(await input.inputValue(), '保留小记草稿')
  holdMcp.resolve()
  holdMcp = undefined
  await chat.getByRole('button', { name: '连接 MCP', exact: true }).waitFor()
  assert.equal(await chat.locator('.yn-plug').getAttribute('aria-pressed'), 'true')
  await chat.getByRole('button', { name: '重新检测小记' }).click()
  await chat.getByRole('button', { name: '连接 MCP', exact: true }).click()
  await chat.getByRole('button', { name: '断开 MCP', exact: true }).waitFor()
  assert.equal(await headerMcp.getAttribute('aria-pressed'), 'true')
  assert.deepEqual(mcpActions.slice(-2), [{ action: 'disconnect', confirm: true }, { action: 'connect', confirm: true }])
  assert.match(await harness.locator('option:checked').textContent(), /Codex/)
  assert.match(await chatModel.locator('option:checked').textContent(), /demo/)
  assert.equal(await input.inputValue(), '保留小记草稿')
  assert.ok(await send.isEnabled())
  await chat.getByRole('button', { name: '整理 Wiki', exact: true }).waitFor()
  mcpHint = 'MCP 已登记，当前无法检测。'
  await settings.click()
  await button('关闭流式输出').waitFor()
  await diaryLoaded.waitFor()
  automation.diary.loaded = false
  await button('小记自动化').click()
  await diary.waitFor()
  assert.equal(await diary.getAttribute('aria-checked'), 'true')
  await action('取消').click()
  await auto.waitFor({ state: 'hidden' })
  await diaryLoaded.waitFor({ state: 'hidden' })
  automation.diary.loaded = true
  await button('小记自动化').click()
  await auto.getByText(/已加载日记技能。输入 \/日记/).waitFor()
  await action('取消').click()
  await auto.waitFor({ state: 'hidden' })
  await diaryLoaded.waitFor()
  await mcp.getByText('已配置', { exact: true }).waitFor()
  assert.equal(await mcp.locator('.ready').count(), 0)
  await mcp.getByText(mcpHint).waitFor()
  mcpHint = undefined
  await button('断开 MCP').click()
  await button('连接 MCP').waitFor()
  assert.deepEqual(mcpActions.at(-1), { action: 'disconnect', confirm: true })
  failMcp = true
  await button('连接 MCP').click()
  await mcp.getByText('请先等待小记完成当前任务。').waitFor()
  assert.equal(await mcp.getByRole('button').count(), 0)
  failMcp = false
  mcpState = 'conflict'
  await button('重新检测').click()
  await mcp.getByText('名称冲突').waitFor()
  assert.equal(await mcp.getByRole('button').count(), 0)
  const checks = mcpChecks
  noteRunning = false
  await button('重新检测').click()
  await dialog.getByText('Note 未运行', { exact: true }).waitFor()
  assert.equal(await button('小记自动化').isVisible(), false)
  assert.equal(await mcp.count(), 0)
  assert.equal(mcpChecks, checks)
  noteRunning = true
  available = false
  await button('重新检测').click()
  await dialog.getByText('Orca 未运行', { exact: true }).waitFor()
  assert.equal(await mcp.count(), 0)
  assert.equal(mcpChecks, checks)
  await button('小记自动化').click()
  await auto.getByText(/恢复连接后会继续处理订阅期间导入的论文/).waitFor()
  for (const control of [papers, diary, time, action('保存')]) assert.ok(await control.isDisabled())
  assert.equal(await action('立即补记').isVisible(), false)
  assert.equal(await auto.getByText(/\/日记/).count(), 0)
  await action('取消').click()
  await auto.waitFor({ state: 'hidden' })
  mcpState = 'disconnected'
  available = true
  model = 'updated-model'
  await button('重新检测').click()
  await dialog.getByText(/updated-model/).waitFor()
  assert.equal(await toggle.getAttribute('aria-checked'), 'true')
  await button('恢复默认宽度').click()
  assert.notEqual((await chat.boundingBox()).width, 400)
  await toggle.click()
  await chat.waitFor({ state: 'hidden' })
  assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  await selector.selectOption({ label: 'Agent' })
  await button('关闭设置').click()
  await page.getByRole('button', { name: '展开小记' }).waitFor()
  await mode('Agent').click()
  // If the previously missing Bot is already present, do not open a duplicate form.
  await noteShortcut('create-xiaoji')
  await dialog.getByText(/updated-model/).waitFor()
  await dialog.getByText(/小记已就绪。关闭设置后/).waitFor()
  assert.equal(await form.count(), 0)
  await button('关闭设置').click()
  await noteShortcut('xiaoji-automation')
  await papers.waitFor()
  await action('取消').click()
  await button('关闭设置').click()
  assert.equal(await mode('Agent').getAttribute('aria-current'), 'page')
  await settings.click()
  await selector.selectOption({ label: 'Note' })
  await dialog.getByText(/updated-model/).waitFor()
  assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  await button('打开小记').click()
  await dialog.waitFor({ state: 'hidden' })
  await input.waitFor()
  assert.equal(await input.inputValue(), '保留小记草稿')
  assert.equal(await editor.inputValue(), '保留原始笔记')
  assert.match(await chatModel.locator('option:checked').textContent(), /updated-model/)
  assert.equal(creates.length, 1)
  assert.equal(mcpActions.length, 7)
  assert.equal(frames, 1)

  // A manual disconnect also survives a fresh visit. Check the narrowest
  // assistant layout independently of the settings dialog's responsive size.
  await page.clock.install()
  await page.goto(link)
  await chat.getByRole('button', { name: '连接 MCP', exact: true }).waitFor()
  assert.equal(mcpActions.length, 7)
  for (const width of [296, 320, 360, 400, 520]) {
    await chat.evaluate((el, size) => el.style.setProperty('flex-basis', size + 'px'), width)
    assert.ok(await chat.locator('.yn-head').evaluate(el => el.scrollWidth <= el.clientWidth),
      '小记标题栏不应横向溢出 ' + width)
  }
  await calendar.waitFor()
  assert.equal(await welcome.isVisible(), false)
  await chat.locator('[data-activity=running]').waitFor()
  await editor.fill('补全摘要时保留笔记草稿')
  automation.paper = { state: 'idle', completed: 1, revision: 1 }
  await page.clock.fastForward(16000)
  await page.frameLocator('.yy-note-frame').locator('body[data-refresh=yes]').waitFor()
  assert.equal(await editor.inputValue(), '补全摘要时保留笔记草稿')
  assert.equal(await calendar.getAttribute('data-activity'), 'idle')
  automation.bot = 'conflict'
  await calendar.click()
  await auto.getByText(/多个同名小记/).waitFor()
  for (const control of [papers, diary, time, action('保存')]) assert.ok(await control.isDisabled())
  automation.bot = 'ready'
  automation.diary.state = 'conflict'
  automation.diary.hint = '已保留原计划。'
  await action('重新检测').click()
  await auto.getByText('已保留原计划。').waitFor()
  assert.ok(await diary.isDisabled())
  assert.ok(await papers.isEnabled())
  await papers.click()
  await action('保存').click()
  await auto.getByText('已保存。').waitFor()
  assert.deepEqual(automationActions.at(-1), { action: 'save', confirm: true, papers: false, enabled: true, time: '21:45' })
  await action('取消').click()
  automation.diary.state = 'ready'
  automation.diary.hint = undefined
  await calendar.click()
  await auto.getByText(/已加载日记技能。输入 \/日记/).waitFor()
  await diary.click()
  assert.equal(await auto.getByText(/\/日记/).count(), 0)
  assert.ok(await auto.getByText(/关闭后会卸载技能，保留已有日记/).isVisible())
  assert.equal(await action('立即补记').isVisible(), false)
  await action('保存').click()
  await auto.waitFor({ state: 'hidden' })
  assert.deepEqual(automationActions.at(-1), { action: 'save', confirm: true, papers: false, enabled: false, time: '21:45' })
  await calendar.click()
  await papers.waitFor()
  assert.equal(await papers.getAttribute('aria-checked'), 'false')
  assert.equal(await diary.getAttribute('aria-checked'), 'false')
  assert.equal(await auto.getByText(/\/日记/).count(), 0)
  await action('取消').click()
  await auto.waitFor({ state: 'hidden' })
  legacy = 'without-bot'
  await calendar.click()
  await auto.getByText(/请更新并重启 YY/).waitFor()
  assert.ok(await action('保存').isDisabled())
  legacy = true
  const beforeReload = automationChecks
  await action('重新检测').click()
  await auto.getByText(/请更新并重启 YY/).waitFor()
  assert.ok(automationChecks > beforeReload)
  assert.ok(await action('保存').isDisabled())
  await action('取消').click()
  assert.equal(automationActions.length, 5)

  await page.evaluate(() => localStorage.setItem('yy.plugins.disabled.v1', JSON.stringify(['read', 'write', 'note'])))
  await page.goto(link)
  const manager = page.getByRole('dialog', { name: '插件管理' })
  const noteSwitch = manager.getByRole('switch', { name: 'Note', exact: true })
  await noteSwitch.waitFor()
  assert.equal(await noteSwitch.getAttribute('aria-checked'), 'false')
  await manager.getByRole('button', { name: '关闭插件管理' }).click()
  await mode('Agent').waitFor()
  assert.equal(await mode('Note').count(), 0)
  assert.equal(await chat.count(), 0)
  assert.equal(frames, 2)
  assert.deepEqual(errors, [])
})
