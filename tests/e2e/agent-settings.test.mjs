import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

test('运行环境按需检测和引导修复，独立于 Agent 启停并保留原会话', { timeout: 60000 }, async t => {
  const server = await createServer({
    configFile: false, publicDir: false, logLevel: 'error',
    root: fileURLToPath(new URL('../../frontend/', import.meta.url)),
    // Switching off Agent mounts Read. Keep its icon prebundle local to this test.
    cacheDir: fileURLToPath(new URL('../../.cache/vite-agent-settings/', import.meta.url)),
    optimizeDeps: { noDiscovery: true, include: ['lucide'] },
    server: { host: '127.0.0.1', port: 0, hmr: false },
  })
  await server.listen()
  t.after(() => server.close())
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1024, height: 760 } })
  await returningUser(page)
  page.setDefaultTimeout(8000)
  await page.route('**/api/read/providers*', route => {
    if (route.request().method() !== 'GET') return route.abort()
    return route.fulfill({ json: [
      { id: 'deepl', name: 'DeepL', kind: 'engine', configured: false, local: false, models: [], revision: 'mock', agent: '' },
    ] })
  })
  const errors = []
  const calls = []
  let frameLoads = 0
  let reject = true
  let failed = false
  let hold
  const codex = { id: 'codex', name: 'Codex', status: 'missing', source: 'override', reason: 'stale-extension' }
  const report = {
    desktop: { installed: true, version: '1.4.305' },
    profile: 'local-default',
    agents: [
      codex,
      { id: 'claude', name: 'Claude Code', status: 'unknown', source: 'default', reason: 'not-on-path' },
      { id: 'gemini', name: 'Gemini CLI', status: 'found', source: 'path' },
    ],
  }
  const base = 'http://127.0.0.1:' + server.httpServer.address().port
  let libraryReads = 0
  await page.route('**/api/skills/library**',route=>{
    assert.equal(route.request().method(),'GET')
    if (route.request().url().endsWith('/orca')) return route.fulfill({json:{items:[],warning:'Orca 离线',readerFile:'D:/YY/yy-note-read/SKILL.md',
      readers:[{name:'yy-note-read',version:'d'.repeat(64),origin:'YY 内置 · 只读 Note',bindings:[]}]}})
    libraryReads++
    return route.fulfill({json:{items:[{name:'chart',version:'b'.repeat(64),origin:'demo/plot',bindings:[]}]}})
  })
  page.on('pageerror', e => errors.push(e.message))
  await page.route('http://127.0.0.1:6768/web-index.html', route => {
    frameLoads++
    return route.fulfill({ contentType: 'text/html', body: '<textarea></textarea>' })
  })
  await page.route('**/api/orca/**', async route => {
    const request = route.request()
    const action = new URL(request.url()).pathname.split('/').pop()
    if (action === 'status') {
      return route.fulfill({ json: { available: true, supported: true, running: true, installed: true, operation: null } })
    }
    assert.equal(request.method(), 'POST')
    assert.equal(request.headers().origin, base)
    assert.equal(request.headers()['x-yy-action'], '1')
    assert.equal(request.postData(), null)
    calls.push(action)
    if (action === 'desktop') {
      return route.fulfill(reject ? { status: 503, json: { error: '无法验证 Orca 桌面端的数字签名。' } } : { json: { ok: true } })
    }
    assert.equal(action, 'diagnostics')
    if (failed) return route.fulfill({ status: 503, json: {} })
    if (hold) await hold.promise
    return route.fulfill({ json: report })
  })
  await page.goto(base)
  await page.getByRole('button', { name: '已有配对？', exact: true }).click()
  await page.getByRole('button', { name: '使用已有连接', exact: true }).click()
  const draft = page.frameLocator('iframe').getByRole('textbox')
  await draft.fill('研究计划草稿')
  const open = page.getByRole('button', { name: '设置', exact: true })
  const dialog = page.getByRole('dialog', { name: 'YY 设置 Agent' })
  const button = name => dialog.getByRole('button', { name, exact: true })
  const desktop = button('打开 Orca 桌面端')
  const check = button('重新检测')
  const codexRow = dialog.getByRole('listitem').filter({ hasText: 'Codex' })
  assert.deepEqual(calls, [])
  await open.focus()
  await page.keyboard.press('Enter')
  await dialog.getByText('v1.4.305').waitFor()
  await dialog.getByText('运行中').waitFor()
  await codexRow.getByText('路径失效').waitFor()
  await codexRow.getByText(/扩展程序已不存在/).waitFor()
  await dialog.getByText('待确认').waitFor()
  assert.deepEqual(calls, ['diagnostics'])
  assert.equal(libraryReads,0)
  const summary = dialog.getByText('共享技能 · Orca 工作区')
  await summary.click()
  await dialog.getByText(/Orca 离线/).waitFor()
  assert.equal(libraryReads,1)
  const chart = dialog.getByRole('checkbox',{name:'为 Orca 启用 chart'})
  const reader = dialog.getByRole('checkbox',{name:'为 Orca 启用 yy-note-read'})
  assert.equal(await reader.isChecked(),false)
  assert.equal(await reader.isDisabled(),true)
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.singleReader=text}}}))
  await button('复制单次查阅指令').click()
  assert.match(await page.evaluate(()=>window.singleReader),/D:\/YY\/yy-note-read\/SKILL\.md.*只读/)
  assert.equal(await reader.isChecked(),false)
  assert.equal(await chart.isChecked(),false)
  assert.equal(await chart.isDisabled(),true)
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 620 })
    await page.emulateMedia({ colorScheme: width <= 768 ? 'dark' : 'light' })
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth &&
      el.querySelector('.settings-content').scrollWidth <= el.querySelector('.settings-content').clientWidth))
  }
  await summary.click()
  await desktop.click()
  await dialog.getByText(/无法验证 Orca 桌面端/).waitFor()
  reject = false
  await desktop.click()
  await dialog.getByText(/已请求打开桌面端/).waitFor()
  assert.deepEqual(calls, ['diagnostics', 'desktop', 'desktop'])
  Object.assign(codex, { source: 'path', status: 'found', reason: undefined })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await codexRow.getByText('已找到').waitFor()
  assert.equal(await dialog.getByText('路径失效').count(), 0)
  const all = button('查看全部 47 项')
  assert.equal(await all.count(), 0)
  report.agents.push(
    ...Array.from({ length: 40 }, (_, index) => ({
      id: 'other-' + index, name: 'Other Agent ' + index, status: 'unknown', source: 'default', reason: 'not-on-path',
    })),
    { id: 'custom', name: 'User CLI', status: 'unknown', source: 'override', reason: 'access' },
    { id: 'dsh', name: 'DeepSeek Harness', status: 'missing', source: 'default', reason: 'missing-dependency' },
    { id: 'claude-agent-teams', name: 'Claude Agent Teams', status: 'unknown', source: 'default', reason: 'unsupported-runtime' },
    { id: 'off', name: 'Disabled CLI', status: 'unknown', source: 'override', reason: 'disabled' },
  )
  await check.click()
  await all.waitFor()
  const list = dialog.locator('#agent-commands')
  const rows = list.getByRole('listitem')
  assert.deepEqual(await rows.locator('strong').allTextContents(), ['DeepSeek Harness', 'User CLI', 'Codex'])
  await rows.getByText('缺少依赖').waitFor()
  await rows.getByText(/配套命令 dsh/).waitFor()
  await dialog.getByText('已找到 2 项').waitFor()
  const beforeFilter = calls.length
  await all.click()
  assert.equal(await rows.count(), 47)
  assert.ok(await list.evaluate(el => el.scrollHeight > el.clientHeight))
  const search = dialog.getByRole('searchbox', { name: '搜索 Agent' })
  await page.setViewportSize({ width: 320, height: 600 })
  await search.fill('CLAUDE-AGENT-TEAMS')
  assert.equal(await rows.count(), 1)
  await rows.getByText('不支持', { exact: true }).click()
  await rows.getByText(/不支持在 Windows 上启动/).waitFor()
  assert.ok(await list.evaluate(el => el.scrollWidth <= el.clientWidth))
  await search.fill('disabled cli')
  await rows.getByText('已停用').click()
  await rows.getByText(/已在 Orca 中停用/).waitFor()
  await search.fill('missing agent')
  await dialog.getByText('没有匹配的 Agent').waitFor()
  await button('收起列表').click()
  assert.equal(await rows.count(), 3)
  assert.equal(calls.length, beforeFilter)
  await all.click()
  assert.equal(await rows.count(), 47)
  assert.equal(await search.inputValue(), '')
  await page.setViewportSize({ width: 1024, height: 760 })
  failed = true
  await check.click()
  await dialog.getByText(/未收到检测结果/).waitFor()
  assert.equal(await rows.count(), 0)
  assert.equal(await search.isVisible(), false)
  assert.ok(await desktop.isDisabled())
  failed = false
  report.profile = 'unavailable'
  report.agents = [{ id: 'codex', name: 'Codex', status: 'unknown', source: 'default', reason: 'unverified' }]
  await check.click()
  await dialog.getByText(/无法读取本机默认配置/).waitFor()
  await codexRow.getByText('配置未知').waitFor()
  await codexRow.getByText('待确认').waitFor()
  assert.equal(await codexRow.getByText('默认命令').count(), 0)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  assert.ok(await open.evaluate(el => document.activeElement === el))
  assert.equal(await draft.inputValue(), '研究计划草稿')
  assert.equal(frameLoads, 1)
  await page.getByRole('button', { name: '插件管理', exact: true }).click()
  await page.getByRole('switch', { name: 'Agent' }).click()
  await page.getByRole('button', { name: '关闭插件管理' }).click()
  await open.click()
  await dialog.getByText('v1.4.305').waitFor()
  assert.equal(await page.locator('iframe').count(), 0)
  hold = Promise.withResolvers()
  await check.click()
  await dialog.getByText(/正在检查本机/).waitFor()
  assert.equal(await codexRow.count(), 1)
  assert.ok(await check.isDisabled())
  assert.ok(await desktop.isDisabled())
  await button('关闭设置').click()
  hold.resolve()
  await page.locator('.agent-settings').waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
})
