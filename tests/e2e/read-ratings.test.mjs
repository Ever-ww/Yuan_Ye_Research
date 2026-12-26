import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'
import { returningUser } from '../fixtures/returning-user.mjs'
import { samplePDF } from '../fixtures/sample-pdf.mjs'

test('Read 期刊评级从配置到查询、纠正、筛选、自动导入和清除', { timeout: 80000 }, async t => {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'yy-read-ratings-'))
  let browser, vite
  t.after(async () => {
    await browser?.close()
    await vite?.close()
    tmp.remove()
  })
  vite = await createServer({ server: { host:'127.0.0.1', port:0, strictPort:false, hmr:false },
    cacheDir:tmp.path, logLevel:'error' })
  await vite.listen()
  const origin = 'http://127.0.0.1:' + vite.httpServer.address().port
  browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  const page = await browser.newPage({ viewport:{ width:1440, height:880 }, serviceWorkers:'block' })
  await returningUser(page)
  page.setDefaultTimeout(10000)
  const errors = [], calls = []
  const settings = { configured:false, revision:'0', automatic:false, cacheCount:0 }
  const pdf = samplePDF('Metrics')
  const make = id => ({ id, name:id+'.pdf', kind:'pdf', parentId:null, deleted:false, size:pdf.length,
    title:'Scientific visualization in the classroom', author:'J. Chen', year:'2025', pages:12,
    modified:'2026-10-05T00:00:00Z', abstract:'Sample abstract' })
  const papers = [make('alpha'),make('beta')]
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const r = route.request()
    const { pathname:p, origin:host } = new URL(r.url())
    const json = (value, status = 200) => route.fulfill({json:value, status})
    if (host !== origin) { errors.push('external request'); return route.abort() }
    if (!p.startsWith('/api/')) return route.continue()
    if (p === '/api/read/providers' || p === '/api/read/settings') return json([])
    if (p === '/api/read/xiaoshi') return json({state:'ready',agent:'codex',model:'demo',revision:'test'})
    if (p === '/api/read/items') return json(papers.map(item => ({ ...item, rating:
      settings.configured ? { ...item.rating, ...settings } : undefined })))
    if (p.endsWith('/pdf')) return route.fulfill({body:pdf, contentType:'application/pdf'})
    if (p === '/api/read/files') {
      const paper = make('imported' + papers.length)
      papers.push(paper)
      return json(paper, 201)
    }
    if (p === '/api/read/easyscholar/settings') return json(settings)
    if (p.startsWith('/api/read/easyscholar/')) {
      const body = r.postDataJSON()
      assert.equal(r.headers()['x-yy-action'], '1')
      assert.equal(body.revision, settings.revision)
      if (p.endsWith('/test')) {
        assert.equal(body.key, 'demo-secret')
        return json({ message:'测试成功' })
      }
      if (p.endsWith('/save')) {
        assert.equal(body.key, settings.configured ? undefined : 'demo-secret')
        settings.configured = true
        settings.automatic = body.automatic
        settings.hiddenMetrics = body.hiddenMetrics
      } else {
        for (const paper of papers) delete paper.rating
        settings.cacheCount = 0
        if (p.endsWith('/clear')) settings.configured = settings.automatic = false
      }
      settings.revision = String(Number(settings.revision) + 1)
      return json(settings)
    }
    if (p.endsWith('/rating')) {
      const id = p.split('/').at(-2)
      const body = r.postDataJSON()
      assert.equal(body.revision, settings.revision)
      assert.equal(body.key, undefined)
      calls.push({id,...body})
      if (body.refresh) return json({detail:'查询超时，请重试。'}, 502)
      if (!body.automatic && !body.publication && !body.doi) return json({detail:'未识别到 DOI。'}, 422)
      const paper = papers.find(doc => doc.id === id)
      const venue = body.publication || 'Nature'
      settings.cacheCount++
      paper.rating = { publication:venue, doi:body.doi || '', checked:'2026-12-20T12:00:00Z',
        metrics:[{key:'sci',label:'JCR',value:'Q1'},{key:'sciif',label:'IF',value:'6.5'},
          {key:'ccf',label:'CCF',value:'A'},{key:'pku',label:'北大核心',value:'收录'}] }
      return json({...paper.rating,...settings})
    }
    return json({available:false})
  })
  const button = (name, scope = page) => scope.getByRole('button',{name,exact:true})
  const report = page.locator('.rl-rating')
  const field = report.getByRole('textbox')
  const form = page.getByRole('form', {name:'easyScholar 配置'})
  const alpha = page.getByRole('option',{name:'alpha.pdf'})
  const filter = page.getByLabel('按期刊评级筛选或排序')
  const close = () => button('关闭设置').click()
  await page.goto(origin+'/?plugin=read')
  await alpha.click()
  await button('配置 easyScholar').click()
  const key = form.getByLabel('API Key', { exact:true })
  await key.fill('demo-secret')
  assert.equal(await key.getAttribute('type'), 'password')
  assert.equal(await form.getByRole('link').getAttribute('href'),'https://www.easyscholar.cc/console/user/open')
  await button('测试连接',form).click()
  await form.getByText('测试成功').waitFor()
  assert.equal(settings.configured,false)
  await button('保存',form).click()
  await form.getByText(/已保存/).waitFor()
  assert.equal(await key.inputValue(),'')
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('demo-secret')),false)
  await close()
  await field.waitFor()
  assert.equal(calls.length,0)
  await button('查询评级',report).click()
  await report.getByText('未识别到 DOI。').waitFor()
  await field.fill('Test Journal')
  await field.press('Enter')
  await alpha.getByText('JCR Q1').waitFor()
  await report.getByText('北大核心 收录').waitFor()
  assert.equal(calls.at(-1).publication,'Test Journal')
  await button('刷新期刊评级').click()
  await report.getByText('查询超时，请重试。').waitFor()
  await report.getByText('IF 6.5').waitFor()
  await button('更正发表来源').click()
  await field.fill('10.1000/article')
  await button('查询评级').click()
  await report.getByText(/10\.1000\/article/).waitFor()
  assert.equal(calls.at(-1).doi,'10.1000/article')
  await filter.selectOption('JCR Q1')
  assert.equal(await page.locator('.rl-item').count(),1)
  await filter.selectOption('')
  await page.getByLabel('搜索文献',{exact:true}).fill('Nature')
  assert.equal(await page.locator('.rl-item').count(),1)
  await page.getByLabel('搜索文献',{exact:true}).fill('')
  await button('网格视图').click()
  await alpha.getByText('CCF A').waitFor()
  await button('列表视图').click()
  await alpha.click()
  if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/ratings-library.png'})
  for (const width of [1440, 1024, 768, 320]) {
    await page.setViewportSize({width,height:880})
    assert.deepEqual(await page.locator('.rl-main,.rl-list,.rl-tools').evaluateAll(els =>
      els.filter(el => el.scrollWidth > el.clientWidth+1).map(el=>el.className)),[])
  }
  await page.setViewportSize({width:1440,height:880})
  await button('期刊评级设置').click()
  await form.getByRole('checkbox', {name:'自动查询期刊评级'}).check()
  await form.getByRole('checkbox', {name:'CCF'}).uncheck()
  await button('保存',form).click()
  await form.getByText(/已保存/).waitFor()
  await close()
  await alpha.getByText('CCF A').waitFor({state:'hidden'})
  await report.getByText('CCF A').waitFor()
  await page.locator('.rl-library input[type=file]').setInputFiles(['a','b'].map(name=>({
    name:name+'.pdf', mimeType:'application/pdf', buffer:pdf,
  })))
  await page.getByRole('option',{name:'imported3.pdf'}).getByText('JCR Q1').waitFor()
  assert.deepEqual(calls.filter(c=>c.automatic).map(c=>c.id), ['imported2','imported3'])
  await button('期刊评级设置').click()
  await form.getByRole('button',{name:/清除缓存/}).click()
  await button('确认清除',form).click()
  await form.getByText('已清除评级缓存。').waitFor()
  assert.equal(settings.cacheCount, 0)
  assert.equal(settings.configured, true)
  await button('清除配置',form).click()
  await button('确认清除',form).click()
  await form.getByText(/已清除密钥/).waitFor()
  await close()
  await button('配置 easyScholar').waitFor()
  assert.equal(await page.locator('.rl-badges').count(),0)
  assert.deepEqual(errors,[])
})
