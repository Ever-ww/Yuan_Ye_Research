import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'

const root = resolve(import.meta.dirname, '../../frontend/src')

test('共享聊天输入栏支持图片选择、粘贴、拖放和斜杠菜单，切换草稿时不会串图或误发', {
  timeout: 40000,
}, async t => {
  const [bundle] = await build({
    configFile: false, logLevel: 'silent',
    build: { write: false, lib: {
      entry: join(root, 'shared/agent-composer.ts'), name: 'Composer', formats: ['iife'],
    } },
  })
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ serviceWorkers: 'block' })
  page.setDefaultTimeout(4000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body:
    '<!doctype html><body class="yy-shell"><main class="workspace"><div class="yn-layout">' +
    '<section class="yn-chat" style="--yn-width:100%;justify-content:end"><div class="yn-foot">' +
    '<div class="yn-compose"><textarea></textarea><div class="yn-bar"></div></div></div></section></div></main>' }))
  await page.goto('http://127.0.0.1:5173/')
  for (const name of ['shell/style.css', 'plugins/note/chat.css'])
    await page.addStyleTag({ content: readFileSync(join(root, name), 'utf8') })
  await page.addStyleTag({ content: bundle.output.find(item => item.fileName.endsWith('.css')).source })
  await page.addScriptTag({ content: bundle.output.find(item => item.isEntry).code })
  const data = await page.evaluate(() => {
    const input = document.querySelector('textarea')
    window.abort = new AbortController()
    window.submits = 0
    window.alerts = []
    window.composer = Composer.agentComposer(input, {
      signal: abort.signal,
      localCommands: () => [{ name: 'review', description: '检查文件' }, { name: 'test', description: '运行测试' }],
      commands: async () => {
        if (window.offline) throw Error('原生命令不可用')
        if (window.delay) await new Promise(resolve => { window.release = resolve })
        return [{ name: 'TEST', description: '重名命令' }, { name: 'plan', description: '计划模式' }]
      },
      change: () => {}, error: message => alerts.push(message),
    })
    input.before(composer.tray)
    document.querySelector('.yn-bar').append(composer.tools)
    input.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); submits++ } }
    return document.createElement('canvas').toDataURL('image/png').split(',')[1]
  })

  const input = page.locator('textarea')
  const menu = page.getByRole('listbox', { name: '斜杠命令' })
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 600 })
    await page.emulateMedia({ colorScheme: width < 1000 ? 'dark' : 'light' })
    await input.fill('/')
    await menu.waitFor()
    const box = await menu.boundingBox()
    assert.ok(box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= 600)
    await input.press('ArrowDown')
    await input.press('Enter')
    assert.equal(await input.inputValue(), '/test ')
    assert.equal(await page.evaluate(() => submits), 0)
  }
  await input.fill('/检查')
  await menu.getByRole('option', { name: /review/ }).click()
  assert.equal(await input.inputValue(), '/review ')
  await page.evaluate(() => { window.delay = true })
  await input.fill('/')
  await input.press('ArrowDown')
  assert.equal(await menu.getByRole('option').count(), 2)
  await page.evaluate(() => window.release())
  await menu.getByRole('option', { name: /plan/ }).waitFor()
  assert.equal(await menu.getByRole('option').count(), 3)
  await input.press('Enter')
  assert.equal(await input.inputValue(), '/test ')
  await page.evaluate(() => { window.delay = false; window.offline = true })
  await input.fill('/')
  await menu.getByText('原生命令不可用').waitFor()
  await input.press('Enter')
  assert.equal(await input.inputValue(), '/review ')
  await page.evaluate(() => { window.offline = false })
  await input.fill('/plan')
  await menu.getByRole('option', { name: /plan/ }).click()
  assert.equal(await input.inputValue(), '/plan ')
  await input.fill('草稿')
  await page.getByRole('button', { name: '斜杠命令' }).click()
  await input.press('Tab')
  assert.equal(await input.inputValue(), '/review 草稿')
  await input.press('Enter')
  assert.equal(await page.evaluate(() => submits), 1)
  await input.fill('/')
  await input.press('Escape')
  assert.equal(await menu.count(), 0)

  const picker = page.locator('input[type=file]')
  const png = { name: '示意图.png', mimeType: 'image/jpeg', buffer: Buffer.from(data, 'base64') }
  await picker.setInputFiles(png)
  const open = page.getByRole('button', { name: '预览图片 示意图.png' })
  await open.click()
  await page.getByRole('dialog', { name: '图片预览' }).waitFor()
  await page.keyboard.press('Escape')
  assert.deepEqual(await page.evaluate(() => composer.images()), [{ name: png.name, mimeType: 'image/png', data }])
  for (const kind of ['paste', 'drop']) {
    await page.evaluate(({ kind, data }) => {
      const files = new DataTransfer()
      files.items.add(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], kind + '.png'))
      const event = kind === 'paste' ? new ClipboardEvent(kind, { clipboardData: files })
        : new DragEvent(kind, { dataTransfer: files, bubbles: true })
      document.querySelector('textarea').dispatchEvent(event)
    }, { kind, data })
    await page.getByRole('button', { name: '预览图片 ' + kind + '.png' }).waitFor()
  }
  await page.getByRole('button', { name: '移除图片 drop.png' }).click()
  assert.equal(await page.evaluate(() => composer.images().length), 2)
  await picker.setInputFiles([png, png, png])
  await picker.setInputFiles({ ...png, buffer: Buffer.alloc(4 * 1024 * 1024) })
  await picker.setInputFiles({ ...png, buffer: Buffer.from('not a real png') })
  await page.waitForFunction(() => alerts.length === 3)
  assert.deepEqual(await page.evaluate(() => alerts.map(message => message.includes('4 MiB'))), [false, true, false])
  assert.equal(await page.evaluate(() => composer.images().length), 2)
  await page.evaluate(() => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([new Uint8Array([1, 2])], 'stale.png'))
    document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer }))
    if (!composer.busy()) throw Error('expected a pending upload')
    composer.setImages([])
    composer.lock(true)
  })
  assert.ok(await page.getByRole('button', { name: '添加图片' }).isDisabled())
  assert.equal(await page.evaluate(() => composer.busy()), false)
  assert.deepEqual(await page.evaluate(() => composer.images()), [])
  await page.evaluate(() => composer.lock(false))
  await page.getByRole('button', { name: '斜杠命令' }).click()
  await menu.waitFor()
  await page.evaluate(() => abort.abort())
  assert.equal(await menu.count(), 0)
  assert.equal(await page.evaluate(() => alerts.length), 3)
  assert.deepEqual(errors, [])
})
