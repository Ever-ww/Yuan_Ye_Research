import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { build, preview } from 'vite'

const frontend = fileURLToPath(new URL('../../frontend/', import.meta.url))

test('发布插件的发现、保活、卸载和离线恢复', { timeout: 90000 }, async (t) => {
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(path.join(temp, 'yy-plugin-test-'))
  t.after(async () => {
    const resolved = await realpath(root)
    if (path.dirname(resolved) === temp && path.basename(resolved).startsWith('yy-plugin-test-')) {
      await rm(resolved, { recursive: true, force: true })
    }
  })
  // Keep this lifecycle fixture independent of future plugins in the checkout.
  for (const entry of ['index.html', 'src/shell', 'src/assets', 'src/plugins/contract.ts',
    'src/plugins/registry.ts', 'src/plugins/agent', 'src/shared']) {
    await cp(path.join(frontend, entry), path.join(root, entry), { recursive: true })
  }
  const sample = path.join(root, 'src/plugins/notes')
  await mkdir(sample)
  await writeFile(path.join(sample, 'manifest.ts'), `import icon from '../../assets/yy-logo.png'
  export default {
    id: 'notes', name: 'Notes', order: 1, icon,
    status: 'available', load: () => import('./panel'),
    settings: { title: 'Notes', load: () => import('./settings') }
  }`)
  const writeSettings = version => writeFile(path.join(sample, 'settings.ts'), `export function mount(container) {
    container.textContent = '${version} ' + container.dataset.section
    return () => container.replaceChildren()
  }`)
  await writeSettings('旧版')
  await writeFile(path.join(sample, 'panel.ts'), `export function mount(container) {
    const input = document.createElement('textarea')
    input.setAttribute('aria-label', '笔记')
    container.append(input)
    return () => { input.remove(); document.documentElement.dataset.notesDisposed = 'yes' }
  }`)

  // The isolated plugin tree is outside the checkout's node_modules search path.
  // Bundle the real icons used in Agent's walkthrough, just like the main build.
  const config = { root, configFile: false, logLevel: 'error',
    resolve: { alias: { lucide: path.resolve(frontend, '../node_modules/lucide') } },
  }
  await build(config)
  const server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0 } })
  try {
    const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
    try {
      const page = await browser.newPage()
      await returningUser(page)
      const errors = []
      page.on('pageerror', error => errors.push(error.message))
      const port = server.httpServer.address().port
      const url = 'http://127.0.0.1:' + port
      const agentOrigin = 'http://127.0.0.1:6768'
      let available = false
      await page.route('**/api/orca/status*', route => route.fulfill({
        json: { available, installed: true, supported: true, running: available },
      }))
      await page.route(agentOrigin + '/web-index.html', route => route.fulfill({
        contentType: 'text/html', body: '<h1>Orca Web</h1><textarea aria-label="Agent draft"></textarea>',
      }))
      const nav = page.getByRole('navigation')
      const mode = name => nav.getByRole('button', { name, exact: true })
      const openManager = () => page.getByRole('button', { name: '插件管理', exact: true }).click()
      const closeManager = () => page.getByRole('button', { name: '关闭插件管理' }).click()
      const toggle = name => page.getByRole('switch', { name, exact: true }).click()

      await page.goto(url)
      const pluginsButton = page.getByRole('button', { name: '插件管理', exact: true })
      assert.equal((await pluginsButton.textContent()).trim(), '插件')
      assert.ok(await pluginsButton.locator('svg').isVisible())
      assert.equal(await page.locator('.more-dots').count(), 0)
      assert.equal(await mode('Agent').getAttribute('aria-current'), 'page')
      await mode('Notes').locator('img').evaluate(image => image.decode())
      assert.deepEqual(await nav.getByRole('button').allTextContents(), ['Notes', 'Agent'])
      await openManager()
      assert.equal(await page.getByRole('dialog').getByRole('listitem').count(), 2)
      assert.equal(await page.getByText('待接入').count(), 0)
      await closeManager()
      const recheck = page.getByRole('button', { name: '重新检测' })
      await page.getByRole('button', { name: '启动 Orca 后台', exact: true }).waitFor()
      assert.equal(await page.locator('iframe').count(), 0)
      available = true
      await recheck.click()
      await page.getByRole('button', { name: '连接本机 Orca', exact: true }).waitFor()
      await page.getByRole('button', { name: '已有配对？', exact: true }).click()
      await page.getByLabel('下次直接进入工作区').check()
      await page.getByRole('button', { name: '使用已有连接', exact: true }).click()
      await page.frameLocator('iframe').getByRole('heading', { name: 'Orca Web' }).waitFor()
      const frame = page.locator('iframe')
      assert.equal(await frame.getAttribute('src'), agentOrigin + '/web-index.html')
      const draft = page.frameLocator('iframe').getByRole('textbox', { name: 'Agent draft' })
      await draft.fill('保留 Agent 草稿')
      available = false
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      await recheck.waitFor()
      assert.ok(await frame.isHidden())
      available = true
      await recheck.click()
      await draft.waitFor()
      assert.equal(await draft.inputValue(), '保留 Agent 草稿')
      assert.equal(await frame.getAttribute('src'), agentOrigin + '/web-index.html')
      assert.equal(await frame.evaluate(element => element.contentDocument === null), true)
      const granted = (await frame.getAttribute('allow')).split(';').map(rule => rule.trim()).sort()
      assert.deepEqual(granted, ['clipboard-read', 'clipboard-write', 'fullscreen', 'microphone']
        .map(feature => feature + ' ' + agentOrigin))
      await mode('Notes').click()
      const notes = page.getByRole('textbox', { name: '笔记' })
      await notes.fill('保留笔记')
      await mode('Agent').click()
      assert.equal(await draft.inputValue(), '保留 Agent 草稿')
      await mode('Notes').click()
      assert.equal(await notes.inputValue(), '保留笔记')
      await openManager()
      await toggle('Notes')
      await closeManager()
      assert.equal(await page.locator('html').getAttribute('data-notes-disposed'), 'yes')
      assert.equal(await mode('Notes').count(), 0)
      assert.equal(await mode('Agent').getAttribute('aria-current'), 'page')
      await openManager()
      await toggle('Agent')
      await closeManager()
      assert.equal(await page.locator('iframe').count(), 0)
      await page.reload()
      await page.getByRole('heading', { name: '暂无启用的插件' }).waitFor()
      assert.ok(await nav.isHidden())
      await page.getByRole('button', { name: '打开插件管理' }).click()
      assert.equal(await page.getByRole('switch', { name: 'Notes' }).getAttribute('aria-checked'), 'false')
      await toggle('Notes')
      await closeManager()
      assert.deepEqual(await nav.getByRole('button').allTextContents(), ['Notes'])
      assert.equal(await notes.inputValue(), '')
      await openManager()
      await toggle('Agent')
      await closeManager()
      await mode('Agent').click()
      assert.equal(await draft.inputValue(), '')
      await openManager()
      for (const width of [320, 768, 1024, 1440]) {
        await page.setViewportSize({ width, height: 640 })
        const rail = await page.locator('.mode-rail').boundingBox()
        const workspace = await page.getByRole('main', { includeHidden: true }).boundingBox()
        const manager = await page.getByRole('dialog').boundingBox()
        const plugins = await page.locator('.plugins-button').boundingBox()
        const settings = await page.locator('.settings-button').boundingBox()
        assert.equal(rail.x, 0)
        assert.equal(workspace.x, rail.width)
        assert.equal(workspace.x + workspace.width, width)
        assert.equal(manager.x, rail.width + 8)
        assert.ok(manager.x + manager.width <= width)
        assert.equal(plugins.y + plugins.height + 4, settings.y)
        assert.equal(settings.y + settings.height, 640 - 8)
        assert.equal(manager.y + manager.height, plugins.y + plugins.height)
        assert.ok(manager.y >= 8)
      }
      await closeManager()
      await page.setViewportSize({ width: 320, height: 640 })
      for (const theme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: theme })
        const layout = await page.evaluate(() => {
          const rail = document.querySelector('.mode-rail')
          return { width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
            bg: getComputedStyle(rail).backgroundColor }
        })
        assert.ok(layout.scrollWidth <= layout.width)
        assert.equal(layout.bg, theme === 'light' ? 'rgb(250, 250, 250)' : 'rgb(23, 23, 23)')
      }
      // A failed import on the same build should offer a retry before suggesting a refresh.
      const settingsDialog = page.locator('#yy-settings')
      const settingsChunk = /\/assets\/settings-[^/]+\.js$/
      await page.route(settingsChunk, route => route.fulfill({ status: 404 }))
      await page.locator('.settings-button').click()
      await settingsDialog.getByRole('button', { name: '重试' }).click()
      await settingsDialog.getByText(/仍然无法打开 Notes/).waitFor()
      await page.unroute(settingsChunk)
      await page.reload()
      // A real rebuild removes the old settings chunk while this tab still refers to it.
      await mode('Notes').click()
      await notes.fill('更新前尚未保存')
      await writeSettings('新版')
      await build(config)
      await page.evaluate(() => document.querySelector('#app').dispatchEvent(
        new CustomEvent('yy:open-settings', { detail: { id: 'notes', section: 'display' } }),
      ))
      await settingsDialog.getByText(/YY 已更新.*保存草稿/).waitFor({ timeout: 8000 })
      assert.equal(await page.locator('textarea[aria-label="笔记"]').inputValue(), '更新前尚未保存')
      await settingsDialog.getByRole('button', { name: '刷新工作台' }).click()
      await settingsDialog.getByText('新版 display').waitFor({ timeout: 8000 })
      await page.reload()
      await mode('Agent').waitFor()
      assert.equal(await settingsDialog.isVisible(), false)
      // Remove only files created by this test. Rebuild to exercise manifest discovery.
      await rm(path.join(sample, 'manifest.ts'))
      await rm(path.join(sample, 'panel.ts'))
      await rm(path.join(sample, 'settings.ts'))
      await build(config)
      await page.reload()
      await mode('Agent').waitFor()
      assert.equal(await mode('Notes').count(), 0)
      assert.deepEqual(errors, [])
    } finally {
      await browser.close()
    }
  } finally {
    await server.close()
  }
})
