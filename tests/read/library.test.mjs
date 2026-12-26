import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer, preview } from 'vite'
import { returningUser } from '../fixtures/returning-user.mjs'

test('文献库与项目库保持相同的标题、列表、导航和详情布局，窄屏保留目录、详情和视图切换', {
  timeout: 60000,
}, async t => {
  const cache = mkdtempDisposableSync(join(tmpdir(), 'yy-library-'))
  let server, browser
  t.after(async () => {
    await browser?.close()
    await server?.close()
    cache.remove()
  })
  const listen = { host:'127.0.0.1', port:0, strictPort:false, hmr:false }
  server = process.env.YY_TEST_PREVIEW
    ? await preview({ preview:listen })
    : await createServer({ server:listen, cacheDir:cache.path, logLevel:'error' })
  if (!process.env.YY_TEST_PREVIEW) await server.listen()
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  browser = await chromium.launch({ executablePath:process.env.YY_TEST_CHROMIUM || undefined })
  const page = await browser.newPage({viewport:{width:1440, height:760}, serviceWorkers:'block'})
  await returningUser(page)
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const common = {parentId:null, deleted:false, modified:'2026-01-02T03:04:00Z'}
  const folder = {...common, id:'folder', kind:'folder', name:'deep learning'}
  const item = {...common, id:'paper', name:'Sparse Attention and Learning with Continuous Retrieval in Large Language Models'}
  await page.route('**/*', route => {
    const req = route.request()
    const {origin:host,pathname:path} = new URL(req.url())
    const json = value => route.fulfill({json:value})
    if (host === origin && req.method() === 'GET') {
      if (!path.startsWith('/api/')) return route.continue()
      if (path === '/api/orca/status') return json({available:false})
      if (path === '/api/read/providers') return json([{id:'google',name:'Google 翻译',models:[],kind:'engine'}])
      if (path === '/api/read/xiaoshi') return json({state:'ready',agent:'codex',model:'example',revision:'test'})
      if (path === '/api/read/items') return json([folder,{...item,kind:'pdf',name:item.name+'.pdf',size:10000}])
      if (path === '/api/read/auto-summary') return json({enabled:false,available:false,changed:false})
      if (path === '/api/write/projects') return json([{...item,kind:'project',main:'main.tex'}])
    }
    errors.push(req.method()+' '+path)
    return route.abort()
  })

  const metrics = selectors => page.evaluate(keys => keys.map(key => {
    const el = document.querySelector(key)
    const style = getComputedStyle(el)
    return [el.offsetHeight, style.fontSize, style.fontWeight, style.color]
  }), selectors)
  const screenshot = async label => {
    if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/v015-library-'+label+'.png'})
  }
  await page.goto(origin+'/?plugin=write')
  await page.locator('.wl-name').first().waitFor()
  const write = await metrics(['.ww-tabs','.wl-nav h2','.wl-center h2','.wl-import h2','.wl-location[aria-current]',
    '.wl-actions','.wl-search input','.wl-columns','.wl-row:not(.wl-columns)','.wl-row time','.wl-count'])
  const displayedDate = await page.locator('.wl-row time').textContent()
  await screenshot('write')
  await page.goto(origin+'/?plugin=read')
  const row = page.getByRole('option',{name:folder.name})
  await row.waitFor()
  const read = await metrics(['.read-strip','.rl-nav h2','.rl-main h2','.rl-details h2','.rl-location[aria-current]',
    '.rl-tools','.rl-search input','.rl-headings','.rl-item','.rl-item time','.rl-footer'])
  assert.deepEqual(read, write)
  assert.equal(await row.locator('time').textContent(), displayedDate)
  const button = name => page.getByRole('button',{name, exact:true})
  for (const width of [1440,1121,1120,1024,768,320]) {
    await page.setViewportSize({width,height:760})
    await page.emulateMedia({colorScheme:width === 768 ? 'dark' : 'light'})
    assert.equal(await page.locator('.rl-nav').isVisible(), width > 786)
    assert.equal(await page.locator('.rl-details').isVisible(), width > 1120)
    const overflows = () => page.locator('.rl-main, .rl-tools, .rl-list').evaluateAll(nodes =>
      nodes.filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.className))
    assert.deepEqual(await overflows(), [], 'list '+width)
    await screenshot('read-'+width)
    await button('网格视图').click()
    assert.deepEqual(await overflows(), [], 'grid '+width)
    await button('列表视图').click()
  }
  await button('展开文献目录').click()
  await button('全部文献').click()
  await row.click()
  await button('显示详情').click()
  await button('打开文件夹').waitFor()
  await button('收起详情').click()
  await row.dblclick()
  await page.locator('.rl-path').getByRole('heading',{name:folder.name}).waitFor()
  await button('上级目录').click()
  await row.waitFor()
  assert.deepEqual(errors, [])
})
