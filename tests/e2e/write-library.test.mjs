import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'

test('Write 项目库支持筛选、文件夹、菜单、导入预览与小屏操作，已打开的项目受保护', {
  timeout: 60000,
}, async t => {
  // An isolated copy of the real library. No project on this computer is touched.
  const src = resolve(import.meta.dirname, '../../frontend/src')
  const [{ output }] = await build({
    configFile: false, logLevel: 'error', publicDir: false,
    build: {
      write: false, minify: false,
      lib: { entry: resolve(src, 'plugins/write/library.ts'), formats: ['es'], fileName: 'library' },
    },
  })
  const style = ['shell/style.css', 'plugins/write/write.css']
    .map(file => readFileSync(resolve(src, file), 'utf8')).join('\n')
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
  await returningUser(page)
  page.setDefaultTimeout(10000)
  const issues = [], uploads = [], origin = 'http://127.0.0.1:5173'
  const items = ['会议论文', '毕业论文', 'Sparse Attention', '图神经网络综述', '硕士学位论文', 'Retrieval Baselines']
    .map((name, i) => ({
      name, kind: i < 2 ? 'folder' : 'project', id: String(i), parentId: i === 2 ? '0' : null,
      modified: new Date().toISOString(), favorite: i === 3, deleted: false, main: 'main.tex',
    }))
  page.on('pageerror', e => issues.push(e.message))
  await page.route('**/*', route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin === origin) {
      if (url.pathname === '/') return route.fulfill({
        contentType: 'text/html', body:`<!doctype html>
          <meta charset="utf-8"><style>${style}
          ${output.filter(f => f.fileName.endsWith('.css')).map(f => f.source).join('\n')}
          </style><div class="yy-shell"><div></div><div class="workspace" style="position:relative">
            <div class="ww ww-root"><div class="ww-tabs"><button class="active">项目库</button></div>
              <div class="ww-views"><div class="ww-library"></div></div></div></div></div>
          <script type="module">
            import {createLibrary} from '/library.js'
            const tabs = new Map()
            const library = createLibrary(document.querySelector('.ww-library'), async p => {
              window.last = p.name
              tabs.set(p.id, p)
            }, tabs)
            await library.load()
          </script>`,
      })
      if (url.pathname === '/library.js') return route.fulfill({
        contentType: 'text/javascript', body: output.find(f => f.isEntry).code,
      })
      if (req.method() === 'GET' && url.pathname === '/api/write/projects') return route.fulfill({ json: items })
      if (req.method() === 'POST' && req.headers()['x-yy-action'] === '1') {
        if (url.pathname === '/api/write/import/preview') {
          const files = ['figures', 'figures/table.png', 'main.tex', 'draft.tex', 'references.bib', 'paper.cls']
            .map((path, i) => ({kind: i ? 'file' : 'folder', path}))
          return route.fulfill({ json: { files, main: 'main.tex' } })
        }
        if (url.pathname === '/api/write/import') {
          uploads.push(req.postDataBuffer().toString('utf8'))
          return route.fulfill({ json: { ...items[2], name: 'TabR 论文', id: '42' } })
        }
      }
    }
    issues.push(req.method() + ' ' + url.pathname)
    return route.abort()
  })
  const button = name => page.getByRole('button', { name, exact: true })
  const rows = page.locator('.wl-name')
  await page.goto(origin)
  await button('Sparse Attention').click()
  await page.waitForFunction(() => window.last === 'Sparse Attention')
  await button('已收藏').click()
  assert.equal(await rows.count(), 1)
  await button('全部项目').click()
  await page.getByPlaceholder('搜索项目').fill('sparse')
  assert.equal(await rows.count(), 1)
  await page.getByPlaceholder('搜索项目').fill('')
  await button('Sparse Attention 的更多操作').click()
  await button('导出 ZIP').waitFor()
  await page.keyboard.press('Escape')
  await button('Sparse Attention').click({button:'right'})
  await button('重命名').click()
  await page.getByText('请先关闭相关论文标签，再更改项目或文件夹。').waitFor()
  await button('新建项目').click()
  await page.getByRole('dialog').waitFor()
  await button('取消').click()
  await button('网格视图').click()
  await page.locator('.wl-list.grid').waitFor()
  await button('列表视图').click()
  await button('会议论文').click()
  assert.equal(await rows.count(), 1)
  const upcoming = page.waitForEvent('filechooser')
  await button('导入 ZIP').click()
  const picker = await upcoming
  await picker.setFiles({name:'conference-template.zip', mimeType:'application/zip', buffer:Buffer.from('fixture')})
  await button('导入并打开项目').waitFor()
  assert.equal(uploads.length, 0)
  assert.equal(await page.getByLabel('主文件').inputValue(), 'main.tex')
  await page.getByLabel('项目名称').fill('TabR 论文')
  await page.getByLabel('主文件').selectOption('draft.tex')
  for (const width of [1440, 1024, 768, 320]) {
    await page.setViewportSize({width, height:width < 500 ? 660 : 900})
    const fits = await page.locator('.ww-library').evaluate(root =>
      [root, root.querySelector('.wl-import'), root.querySelector('.wl-list')]
        .every(node => node.scrollWidth <= node.offsetWidth + 1))
    assert.ok(fits, '项目库出现横向溢出 ' + width)
    if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/ww-lib-' + width + '.png'})
  }
  await button('导入并打开项目').click()
  await page.waitForFunction(() => window.last === 'TabR 论文')
  assert.equal(uploads.length, 1)
  assert.match(uploads[0], /name="parentId"\s+0/)
  assert.match(uploads[0], /name="main"\s+draft.tex/)
  assert.match(uploads[0], /name="name"\s+TabR 论文/)
  await button('展开项目库').click()
  await button('回收站').click()
  await page.getByText('回收站为空').waitFor()
  assert.deepEqual(issues, [])
})

test('Write 仅隔离待恢复项目，其他标签照常还原，按项目重试并保护父文件夹', { timeout: 60000 }, async t => {
  // Exercise real tab restoration and the library against an isolated in-memory API.
  const src = resolve(import.meta.dirname, '../../frontend/src')
  const bundle = await build({
    configFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, minify: false,
      lib: { entry: resolve(src, 'plugins/write/panel.ts'), name: 'Write', formats: ['iife'] } },
  })
  const { output } = Array.isArray(bundle) ? bundle[0] : bundle
  const style = readFileSync(resolve(src, 'shell/style.css'), 'utf8') +
    output.filter(f => f.fileName.endsWith('.css')).map(f => f.source).join('\n')
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ serviceWorkers: 'block' })
  await returningUser(page)
  page.setDefaultTimeout(7000)
  const issues = [], files = [], retries = [], origin = 'http://127.0.0.1:5173'
  const make = (id, name) => ({ id, name, kind: 'project', main: 'main.tex', revision: 'c'.repeat(32),
    parentId: null, modified: new Date().toISOString(), deleted: false, favorite: false })
  const folder = { ...make('folder', '投稿'), kind: 'folder' }
  const pending = { ...make('a'.repeat(32), '异常论文' + '标题'.repeat(36)), parentId: folder.id,
    recoveryPending: true, recoveryDetail: '磁盘文件已被其他程序修改。' }
  const broken = make('broken', '暂不可读'), normal = make('normal', '正常论文')
  const previews = [], keeps = []
  page.on('pageerror', e => issues.push(e.message))
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
      <meta charset="utf-8"><style>${style}</style><div class="yy-shell"><div class="workspace"></div></div>
      <script src="/panel.js"></script><script>
        localStorage.setItem('yy.write.tabs', '${JSON.stringify([pending.id, broken.id, normal.id])}')
        localStorage.setItem('yy.write.active', '"normal"')
        window.hooks = {}
        Write.mount(document.querySelector('.workspace'), window.hooks)
      </script>` })
    if (url.pathname === '/panel.js') return route.fulfill({contentType:'text/javascript', body: output.find(f=>f.isEntry).code})
    const path = url.pathname.replace('/api/write/projects', '')
    if (req.method() === 'GET' && !path) return route.fulfill({ json: [folder, pending, broken, normal] })
    if (req.method() === 'GET' && path === '/api/write/assistant') {
      return route.fulfill({json: { bots: [], connected: false, hint: '', purpose: '论文助手' }})
    }
    if (req.method() === 'GET' && path === '/api/write/compilers') {
      return route.fulfill({json: {engines: ['pdflatex'], synctex: false, tinytex: {state: 'ready'}}})
    }
    if (req.method() === 'GET' && path === '/normal/build') return route.fulfill({json: {ok:false, hasPdf:false, issues:[]}})
    if (req.method() === 'GET' && path === '/normal/sync') return route.fulfill({json: {project:normal, taskActive:false}})
    if (req.method() === 'GET' && path.endsWith('/files')) {
      files.push(path)
      return path === '/normal/files' ? route.fulfill({ json: { project: normal, files: [] } })
        : route.fulfill({ status: 503, json: { detail: '暂不可读' } })
    }
    if (req.method() === 'POST' && req.headers()['x-yy-action'] === '1' && path === '/' + pending.id + '/recovery/retry') {
      retries.push(req.postDataJSON())
      if (retries.length === 1) return route.fulfill({ status: 409, json: { detail: '文件仍有冲突。' } })
      delete pending.recoveryPending
      delete pending.recoveryDetail
      return route.fulfill({json: pending})
    }
    if (req.method() === 'GET' && path === '/' + pending.id + '/recovery/preview') {
      const token = String(previews.length + 1).repeat(64)
      previews.push({revision:pending.revision, token})
      const diff = '--- a/main.tex\n+++ b/main.tex\n@@ -1 +1 @@\n-OldText\n+DiskEdit' + previews.length
      return route.fulfill({ json: { revision:pending.revision, token,
        changes: [{path:pending.main, diff, added:1, removed:1}] } })
    }
    if (req.method() === 'POST' && req.headers()['x-yy-action'] === '1' && path === '/' + pending.id + '/recovery/keep') {
      keeps.push(req.postDataJSON())
      if (keeps.length === 1) return route.fulfill({ status: 409, json: { detail: '文件又发生了变化，请重新查看。' } })
      delete pending.recoveryPending
      delete pending.recoveryDetail
      delete pending.recoveryCanCompare
      pending.revision = 'd'.repeat(32)
      return route.fulfill({json: pending})
    }
    issues.push(req.method() + ' ' + url.pathname)
    return route.abort()
  })
  const button = name => page.getByRole('button', {name, exact:true})
  const dialog = page.getByRole('dialog', {name:'项目待恢复'})
  await page.goto(origin)
  await page.locator('.ww-tab.active').getByText(normal.name).waitFor()
  assert.deepEqual(files, ['/broken/files', '/normal/files'])
  await button('项目库').click()
  await button('投稿 的更多操作').click()
  await button('移入回收站').click()
  await page.getByText(/此文件夹中有待恢复的项目/).waitFor()
  for (const view of ['列表视图', '网格视图']) {
    await button(view).click()
    await button(pending.name).getByText('待恢复').waitFor()
    await button(pending.name).press('Enter')
    await dialog.getByText(pending.recoveryDetail).waitFor()
    assert.equal(await button('查看差异').count(), 0)
    for (const width of [320, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 620 })
      assert.ok(await dialog.evaluate(d => d.scrollWidth <= d.clientWidth + 1 && d.querySelector('.ww-body').scrollWidth <= d.clientWidth + 1))
      assert.ok(await page.locator('.wl-list').evaluate(d => d.scrollWidth <= d.clientWidth + 1))
    }
    await button('稍后处理').click()
  }
  assert.equal(retries.length, 0)
  folder.deleted = pending.deleted = true
  await page.evaluate(() => window.hooks.resumed())
  await button('投稿 的更多操作').waitFor({state:'detached'})
  await button('回收站').click()
  await button('投稿').click()
  assert.equal(await button('永久删除').count(), 0)
  await button(pending.name + ' 的更多操作').click()
  await button('重试恢复').click()
  await dialog.getByText('文件仍有冲突。').waitFor()
  await button('重试恢复').click()
  await page.getByText(/项目仍在回收站中/).waitFor()
  assert.equal(await dialog.count(), 0)
  assert.equal(await page.locator('.wl-list').getByText('待恢复').count(), 0)
  assert.deepEqual(retries, [{revision:pending.revision}, {revision:pending.revision}])

  // A new conflict allows comparison. A stale preview must be discarded before trying again.
  folder.deleted = pending.deleted = false
  Object.assign(pending, { recoveryPending:true, recoveryCanCompare:true, recoveryDetail:'发现外部改动。' })
  await page.evaluate(() => window.hooks.resumed())
  await button('投稿 的更多操作').waitFor()
  await button('全部项目').click()
  await button(pending.name).click()
  await button('查看差异').waitFor()
  assert.equal(previews.length, 0)
  assert.equal(await button('保留当前文件').count(), 0)
  await button('查看差异').click()
  await button('保留当前文件').waitFor()
  assert.match(await dialog.textContent(), /OldText[\s\S]*DiskEdit1/)
  assert.equal(keeps.length, 0)
  await button('保留当前文件').click()
  await dialog.getByText('文件又发生了变化，请重新查看。').waitFor()
  assert.equal(await button('保留当前文件').count(), 0)
  assert.doesNotMatch(await dialog.textContent(), /DiskEdit1/)
  await button('查看差异').click()
  await button('保留当前文件').waitFor()
  assert.match(await dialog.textContent(), /DiskEdit2/)
  await button('保留当前文件').click()
  await dialog.waitFor({state:'detached'})
  await button(pending.name).getByText('待恢复').waitFor({state:'detached'})
  await button(pending.name).waitFor()
  assert.equal(previews.length, 2)
  assert.deepEqual(keeps, previews)
  assert.equal(retries.length, 2)
  assert.deepEqual(files, ['/broken/files', '/normal/files'])
  assert.deepEqual(issues, [])
})
