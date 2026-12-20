import assert from 'node:assert/strict'
import { cp, mkdir, mkdtempDisposable, realpath, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build, preview } from 'vite'

test('没有预置插件时按清单增减入口，多插件独立滚动且管理和设置保持可见', { timeout: 90000 }, async t => {
  const temp = await realpath(tmpdir())
  const fixture = await mkdtempDisposable(path.join(temp, 'yy-plugin-scale-'))
  const root = await realpath(fixture.path)
  assert.equal(path.dirname(root), temp)
  t.after(() => fixture.remove())

  // Copy only the host and shared plugin code. No bundled plugin or Orca service is required.
  const frontend = fileURLToPath(new URL('../../frontend/', import.meta.url))
  const plugins = path.join(root, 'src/plugins')
  await mkdir(plugins, { recursive: true })
  for (const entry of ['index.html', 'src/shell', 'src/assets', 'src/plugins/contract.ts', 'src/plugins/registry.ts']) {
    await cp(path.join(frontend, entry), path.join(root, entry), { recursive: true })
  }
  const config = { root, configFile: false, logLevel: 'error' }
  await build(config)
  const server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0 } })
  t.after(() => server.close())
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 320, height: 360 } })
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const nav = page.locator('.mode-list')
  const buttons = nav.getByRole('button')
  const empty = page.getByRole('heading', { name: '暂无可用插件' })
  await page.goto('http://127.0.0.1:' + server.httpServer.address().port)
  await empty.waitFor()
  assert.equal(await buttons.count(), 0)

  async function add(id, name, order, status = 'available') {
    const folder = path.join(plugins, id)
    await mkdir(folder)
    const panel = status === 'available' ? "load: () => import('../sample-panel')," : ''
    const settings = id === 'tool-00' ? "settings: { title: '工具设置', load: () => import('../sample-panel') }" : ''
    await writeFile(path.join(folder, 'manifest.ts'), `import icon from '../../assets/yy-logo.png'
      export default { ...${JSON.stringify({ id, name, order, status })}, icon, ${panel} ${settings} }`)
  }
  await add('future', '计划中的插件', 0, 'planned')
  await build(config)
  await page.reload()
  await empty.waitFor()
  assert.equal(await buttons.count(), 0)

  await writeFile(path.join(plugins, 'sample-panel.ts'), `export function mount(container) {
    container.textContent = '当前工具 ' + container.dataset.plugin
    return () => container.replaceChildren()
  }`)
  const ids = Array.from({ length: 40 }, (_, i) => 'tool-' + String(i).padStart(2, '0'))
  const longName = '科研文献检索与参考文献管理工具'
  // The lexically first ID goes last. Tied orders must still sort by ID.
  await Promise.all(ids.map((id, i) => add(id, i === 0 ? longName : id, i === 0 ? 20 : 10)))
  await build(config)
  await page.reload()
  const main = page.getByRole('main')
  await main.getByText('当前工具 tool-01', { exact: true }).waitFor()
  assert.deepEqual(await buttons.allTextContents(), [...ids.slice(1), longName])
  const fixedControls = () => page.evaluate(() => ['.plugins-button', '.settings-button'].map(selector => {
    const el = document.querySelector(selector)
    const { x, y, width, height } = el.getBoundingClientRect()
    return { x, y, height, visible: width > 0 && height > 0 && x >= 0 && y >= 0 &&
      x + width <= innerWidth && y + height <= innerHeight }
  }))
  const before = await fixedControls()
  assert.ok(before.every(item => item.visible))
  assert.equal(before[0].x, before[1].x)
  assert.equal(before[0].y + before[0].height + 4, before[1].y)
  assert.equal(before[1].y + before[1].height, 360 - 8)
  assert.ok(await nav.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth))
  await nav.getByRole('button', { name: longName, exact: true }).click()
  await main.getByText('当前工具 tool-00', { exact: true }).waitFor()
  assert.ok(await nav.evaluate(el => el.scrollTop > 0))
  assert.deepEqual(await fixedControls(), before)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
    document.documentElement.scrollHeight <= innerHeight))

  await page.getByRole('button', { name: '插件管理', exact: true }).click()
  const manager = page.getByRole('dialog', { name: '插件管理' })
  assert.equal(await manager.getByRole('switch').count(), ids.length)
  assert.equal(await manager.getByText('计划中的插件').count(), 0)
  const close = manager.getByRole('button', { name: '关闭插件管理' })
  const closeBounds = await close.boundingBox()
  await page.setViewportSize({ width: 1280, height: 900 })
  const title = manager.getByRole('heading', { name: '插件管理' })
  const list = manager.locator('.plugin-list')
  const desktop = await manager.boundingBox()
  assert.equal(desktop.height, 460)
  const headerBounds = () => Promise.all([title.boundingBox(), close.boundingBox()])
  const header = await headerBounds()
  assert.equal(await list.evaluate(el => el.scrollTop), 0)
  await list.hover()
  await page.mouse.wheel(0, 320)
  await page.waitForFunction(() => document.querySelector('.plugin-list').scrollTop > 0)
  assert.deepEqual(await manager.boundingBox(), desktop)
  assert.deepEqual(await headerBounds(), header)
  assert.equal(await manager.evaluate(el => el.scrollTop), 0)

  await page.setViewportSize({ width: 320, height: 360 })
  assert.ok(await manager.evaluate(el => {
    const { top, left, bottom, right } = el.getBoundingClientRect()
    return top >= 0 && left >= 0 && bottom <= innerHeight && right <= innerWidth
  }))
  assert.deepEqual(await close.boundingBox(), closeBounds)
  const last = manager.getByRole('switch', { name: longName })
  await last.click()
  assert.equal(await last.getAttribute('aria-checked'), 'false')
  assert.deepEqual(await close.boundingBox(), closeBounds)
  await last.click()
  await close.click()
  await manager.waitFor({ state: 'hidden' })
  await main.getByText('当前工具 tool-01', { exact: true }).waitFor()
  await nav.getByRole('button', { name: longName, exact: true }).click()
  await main.getByText('当前工具 tool-00', { exact: true }).waitFor()

  await unlink(path.join(plugins, 'tool-00', 'manifest.ts'))
  await build(config)
  await page.reload()
  await main.getByText('当前工具 tool-01', { exact: true }).waitFor()
  assert.deepEqual(await buttons.allTextContents(), ids.slice(1))
  assert.ok(await page.locator('.settings-button').isHidden())
  const [pluginsOnly] = await fixedControls()
  assert.equal(pluginsOnly.y + pluginsOnly.height, 360 - 8)
  assert.deepEqual(errors, [])
})
