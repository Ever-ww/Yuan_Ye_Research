import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'

async function fixture(t) {
  const entry = resolve('frontend/src/plugins/write/diff-fixture.ts').replaceAll('\\', '/')
  const bundle = await build({
    configFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'writer-diff-fixture',
      resolveId(id) { if (id.replaceAll('\\', '/') === entry) return entry },
      load(id) {
        if (id === entry) return [
          "import '../../shell/style.css'",
          "import './write.css'",
          "import './assistant.css'",
          "export { writerDiff } from './writer-diff'",
        ].join('\n')
      },
    }],
    build: { write: false, lib: { entry, name: 'Diff', formats: ['iife'] } },
  })
  const assets = (Array.isArray(bundle) ? bundle[0] : bundle).output
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 540, height: 760 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    if (route.request().url() === 'http://127.0.0.1/') return route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><meta charset="utf-8"><div class="ww"><main class="ww-assistant" style="padding:14px"></main></div>',
    })
    errors.push(route.request().url())
    return route.abort()
  })
  await page.goto('http://127.0.0.1/')
  await page.addStyleTag({ content: assets.find(a => a.fileName.endsWith('.css')).source })
  await page.addScriptTag({ content: assets.find(a => a.type === 'chunk').code })
  const mount = (input, hidden = false) => page.evaluate(({ input, hidden }) => {
    const host = document.querySelector('main')
    host.hidden = hidden
    window.controller?.abort()
    window.controller = new AbortController()
    window.full = 0
    host.replaceChildren(Diff.writerDiff('paper', input, () => window.full++, controller.signal))
  }, { input, hidden })
  const shot = async suffix => {
    if (!process.env.YY_TEST_SHOTS) return
    await page.mouse.move(0, 0)
    await page.locator('main').screenshot({ path: '.cache/wa-diff-' + suffix + '.png' })
  }
  return { page, errors, mount, shot }
}

test('小编文件卡片按需请求单文件差异，正确显示各段新旧行号和历史统计', { timeout: 45000 }, async t => {
  const { page, errors, mount, shot } = await fixture(t)
  const file = { path: 'sections/实验 + #1 & 2.tex', kind: 'file', added: 3, removed: 2 }
  const big = { path: 'very-long-path/'.repeat(5) + 'results.bib', kind: 'file', added: 407, removed: 0 }
  const other = { path: 'assets/plot.pdf', kind: 'file', added: 0, removed: 0, binary: true }
  const folder = { path: '主文件', kind: 'folder', added: 0, removed: 0 }
  const main = { ...folder, kind: 'main' }
  const versions = { before: 'previous', revision: 'current' }
  const requests = []
  let failed = false
  await page.route('**/api/write/projects/paper/diff?*', route => {
    const query = Object.fromEntries(new URL(route.request().url()).searchParams)
    requests.push(query)
    if (query.toRevision === 'switch') {
      const items = [
        { ...folder, diff: '新增 主文件' }, { ...main, diff: '- first.tex\n+ last.tex' },
      ]
      return route.fulfill({ json: items })
    }
    if (query.summary) {
      errors.push('unexpected summary request')
      return route.abort()
    }
    if (query.path === file.path) return route.fulfill({ json: [{ ...file, diff: [
      '--- a/' + file.path, '+++ b/' + file.path,
      '@@ -3,3 +3,4 @@', ' \\section{Method}', '-Before', '+After', '+An extra result.', ' More',
      '@@ -80 +81 @@', '--- old', '+++ <img src=x>', '\\ No newline at end of file',
    ].join('\n') }] })
    if (query.path === big.path) return route.fulfill({ json: [{ ...big, diff: [
      '@@ -0,0 +1,407 @@', '+' + 'x'.repeat(2000), ...Array.from({ length: 406 }, (_, i) => '+entry-' + i),
    ].join('\n') }] })
    if (!failed) {
      failed = true
      return route.fulfill({ status: 409, json: { detail: '暂时无法读取历史版本。' } })
    }
    return route.fulfill({ json: [{ ...other, diff: '新增 assets/plot.pdf' }] })
  })
  const summary = page.locator('.wd-head')
  const first = page.locator('details').first()
  const second = page.locator('details').nth(1)
  const open = first.locator('summary')
  await mount({ ...versions, files: [file.path], changes: [file] })
  await summary.getByText('1 个已更改的文件').waitFor()
  assert.equal(await summary.locator('.wa-added').innerText(), '+3')
  assert.equal(await summary.locator('.wa-removed').innerText(), '−2')
  assert.equal(await open.locator('.wd-counts').textContent(), '+3−2')
  assert.match(await open.innerText(), /TEX/)
  await page.getByRole('button', { name: '查看更改', exact: true }).click()
  assert.equal(await page.evaluate(() => window.full), 1)
  assert.equal(await first.evaluate(el => el.open), false)
  assert.deepEqual(requests, [])
  await shot('collapsed')
  await open.press('Enter')
  await first.locator('table').waitFor()
  assert.deepEqual(requests, [{ fromRevision: 'previous', toRevision: 'current', path: file.path, kind: 'file' }])
  const rows = await first.locator('tr:has(.wd-code)').evaluateAll(nodes =>
    nodes.map(node => Array.from(node.cells, cell => cell.textContent)))
  assert.deepEqual(rows, [
    ['3', '3', ' ', '\\section{Method}'], ['4', '', '-', 'Before'], ['', '4', '+', 'After'],
    ['', '5', '+', 'An extra result.'], ['5', '6', ' ', 'More'],
    ['80', '', '-', '-- old'], ['', '81', '+', '++ <img src=x>'],
  ])
  assert.equal(await first.locator('img').count(), 0)
  await shot('expanded')
  await open.click()
  await first.locator('table').waitFor({ state: 'hidden' })
  await open.click()
  await first.locator('table').waitFor()
  assert.equal(requests.length, 1)
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.setViewportSize({ width: 320, height: 640 })
  await shot('dark')
  assert.ok(await first.evaluate(el => el.scrollWidth <= el.clientWidth))

  // Summaries come with the turn. Neither mounting nor showing it should fetch any diff.
  await mount({ ...versions, files: [file.path, big.path], changes: [file, big] }, true)
  assert.ok(await summary.isHidden())
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(requests.length, 1)
  await page.locator('main').evaluate(el => el.hidden = false)
  await summary.getByText('+410', { exact: true }).waitFor()
  assert.equal(requests.length, 1)
  assert.equal(await open.locator('.wd-counts').textContent(), '+3−2')
  assert.equal(await second.locator('.wd-counts').textContent(), '+407−0')
  await second.locator('summary').click()
  const more = second.getByRole('button', { name: '显示更多行' })
  await more.waitFor()
  assert.equal(requests.length, 2)
  assert.equal(requests[1].path, big.path)
  assert.equal(await second.locator('tr').count(), 200)
  assert.ok(await second.locator('.wd-body').evaluate(el => el.scrollWidth <= el.clientWidth))
  await more.click()
  await more.click()
  await second.getByText('entry-405', { exact: true }).waitFor()
  assert.equal(await second.locator('.wd-insert').count(), 407)
  assert.equal(await more.count(), 0)
  assert.equal(requests.length, 2)

  await mount({ ...versions, files: [file.path, other.path], changes: [file, other] })
  await second.locator('summary').click()
  await second.getByText('暂时无法读取历史版本。').waitFor()
  await second.getByRole('button', { name: '重试' }).click()
  await second.getByText('新增 assets/plot.pdf').waitFor()
  assert.equal(requests.length, 4)

  await mount({ ...versions, revision: 'switch', files: ['主文件', '主文件'], changes: [folder, main] })
  await first.getByText('· 目录', { exact: true }).waitFor()
  await second.locator('summary').click()
  await second.getByText('last.tex', { exact: false }).waitFor()
  assert.equal(requests.at(-1).kind, 'main')
  assert.equal((await second.locator('.wd-delete .wd-code').innerText()).trim(), 'first.tex')
  assert.deepEqual(await second.locator('.wd-number').allTextContents(), ['', '', '', ''])
  await mount({ ...versions, files: [file.path], counts: { added: 0, removed: 0 } })
  await open.click()
  await summary.getByText('+3', { exact: true }).waitFor()
  assert.equal(await summary.locator('.wa-removed').innerText(), '−2')
  const count = requests.length
  await mount({ ...versions, files: [file.path, big.path], counts: {added: 410, removed: 2} })
  await summary.getByText('+410', { exact: true }).waitFor()
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(requests.length, count)
  await open.click()
  await first.locator('table').waitFor()
  assert.equal(requests.length, count + 1)
  assert.deepEqual(requests.at(-1), {fromRevision:'previous', toRevision:'current', path:file.path})
  assert.equal(await open.locator('.wd-counts').textContent(), '+3−2')
  await summary.getByText('+410', { exact: true }).waitFor()
  assert.deepEqual(errors, [])
})
