import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'
import { returningUser } from '../fixtures/returning-user.mjs'
import { samplePDF } from '../fixtures/sample-pdf.mjs'

const defaults = ['sciif', 'sci', 'sciUp', 'ccf']
const standardOptions = [
  ['sciif','IF'], ['sci','JCR'], ['sciUp','中科院升级版'], ['ccf','CCF'],
  ['sciif5','五年 IF'], ['jci','JCI'], ['eii','EI'], ['cssci','CSSCI'], ['pku','北大核心'],
].map(([key, label]) => ({key, label, category:'publication'}))

async function libraryPage(t) {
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
  return { page, origin }
}

test('小记自动补全须显式开启，能从 Read 跳到 Note 创建、配置和返回', { timeout: 50000 }, async t => {
  const { page, origin } = await libraryPage(t)
  const writes = [], errors = []
  let bot = 'missing', papers = true, enabled = false, probes = 0, needsCitationConsent = false
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const request = route.request()
    const { pathname, origin:host } = new URL(request.url())
    if (host !== origin) return route.abort()
    if (!pathname.startsWith('/api/')) return route.continue()
    const json = value => route.fulfill({json:value})
    if (pathname === '/api/read/auto-summary') {
      if (request.method() === 'POST') {
        assert.equal(request.headers()['x-yy-action'], '1')
        const body = request.postDataJSON()
        writes.push(body)
        enabled = body.enabled
        needsCitationConsent = false
      }
      return json({enabled, available:bot === 'ready' && papers, changed:false, needsCitationConsent})
    }
    if (request.method() !== 'GET') { errors.push(pathname); return route.abort() }
    if (pathname === '/api/note/agent/paper-status') { probes++; return json({bot, papers}) }
    if (pathname === '/api/read/items') return json(['historical', 'legacy', 'complete', 'trash'].map(id => ({
      id, name:id+'.pdf', kind:'pdf', parentId:null, deleted:id==='trash',
      noteState:id === 'historical' ? null : 'done', citationCount:id==='complete' ? 2 : null,
      modified:'2026-10-05T00:00:00Z', size:111, inspected:true, abstract:'Original abstract',
    })))
    if (pathname === '/api/read/providers' || pathname === '/api/read/settings') return json([])
    return json({available:false})
  })
  await page.goto(origin+'/?plugin=read')
  const control = page.getByRole('switch', {name:'小记自动补全'})
  const dialog = page.getByRole('dialog', {name:'小记自动补全'})
  await page.locator('.rl-auto-summary:enabled').waitFor()
  assert.equal(await control.getAttribute('aria-checked'), 'false')
  assert.equal(probes, 0)
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({width, height:780})
    assert.ok(await control.evaluate(el => el.getBoundingClientRect().right <= innerWidth &&
      el.getBoundingClientRect().left >= 0 && el.scrollWidth <= el.clientWidth + 1), '开关应完整可见 ' + width)
  }
  // The Note settings tests exercise the destination, including its native creation form.
  await page.evaluate(() => {
    window.destinations = []
    document.addEventListener('yy:open-settings', event => {
      event.stopPropagation()
      window.destinations.push(event.detail)
    }, true)
  })
  await control.focus()
  await page.keyboard.press('Space')
  await dialog.getByRole('button',{name:'去 Note 创建小记'}).click()
  bot = 'unavailable'
  await control.click()
  await dialog.getByText(/小记暂不可用/).waitFor()
  assert.equal(await dialog.getByText('去 Note 创建小记').count(), 0)
  await page.keyboard.press('Escape')
  bot = 'ready'
  papers = false
  await control.click()
  await dialog.getByRole('button',{name:'去 Note 开启订阅'}).click()
  assert.deepEqual(await page.evaluate(() => window.destinations), [
    {id:'note',section:'create-xiaoji'}, {id:'note',section:'xiaoji-automation'},
  ])
  papers = true
  await control.click()
  await dialog.getByText(/可能产生费用/).waitFor()
  await dialog.getByText(/「论文」和「引用」目录/).waitFor()
  await dialog.getByText(/1 篇待整理摘要和引用，1 篇只需补引用/).waitFor()
  await dialog.getByText(/1 篇摘要和引用已齐全，自动跳过/).waitFor()
  await dialog.getByText(/摘要和引用齐全的论文不会重复提交/).waitFor()
  await dialog.getByRole('button',{name:'取消'}).click()
  assert.deepEqual(writes, [])
  await control.click()
  await dialog.getByRole('button',{name:'开启自动补全'}).click()
  await page.locator('.rl-auto-summary[aria-checked=true]').waitFor()
  needsCitationConsent = true
  await page.reload()
  await control.getByText('仅摘要').waitFor()
  await control.click()
  await dialog.getByText(/为已有摘要的论文补充引用/).waitFor()
  await dialog.getByRole('button',{name:'同时补充引用'}).click()
  await control.getByText('仅摘要').waitFor({state:'hidden'})
  bot = 'unavailable'
  await control.click()
  await dialog.getByRole('button',{name:'关闭自动补全'}).click()
  await page.locator('.rl-auto-summary[aria-checked=false]').waitFor()
  const on = {enabled:true, confirm:true, includeCitations:true}
  assert.deepEqual(writes, [on,on,{enabled:false, confirm:true}])
  assert.deepEqual(errors, [])
})

test('Note 删除后即使关闭自动补全也同步到 Read，保留编辑与选择，仅提交已确认的缺失部分', { timeout: 45000 }, async t => {
  const { page, origin } = await libraryPage(t)
  const pdf = samplePDF('Note sync')
  const errors = [], submissions = []
  const papers = ['summary', 'citations', 'both', 'ready', 'race'].map(id => ({
    id, name:id+'.pdf', kind:'pdf', parentId:null, deleted:false, size:pdf.length, inspected:true,
    noteState:'done', noteAbstract:'小记摘要 ' + id, abstract:'Original abstract.', citationCount:12,
    modified:'2026-10-05T00:00:00Z', rating:{configured:true,revision:'1',automatic:false,publication:'ICLR'},
  }))
  const [summary, citations, both, , race] = papers
  const missingSummary = {noteState:null, noteAbstract:null, noteMissing:'summary'}
  const missingCitations = {citationCount:null, noteMissing:'citations'}
  const missingBoth = {...missingSummary, citationCount:null, noteMissing:'both'}
  // Read stores a generated summary in the main field when the PDF has none.
  Object.assign(summary, {noteAbstract:null,abstract:'小记曾填入的摘要'})
  Object.assign(citations, missingCitations)
  let noteRevision = 0, lists = 0, probes = 0
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const req = route.request()
    const { pathname, origin:host } = new URL(req.url())
    if (host !== origin) return route.abort()
    if (!pathname.startsWith('/api/')) return route.continue()
    const json = value => route.fulfill({json:value})
    if (pathname === '/api/read/auto-summary' && req.method() === 'GET') {
      return json({enabled:false,available:false,changed:false,revision:7,noteRevision})
    }
    if (pathname === '/api/read/items') { lists++; return json(papers) }
    if (pathname === '/api/read/paper-subscription') return json({available:true})
    if (pathname === '/api/note/agent/paper-status') { probes++; return json({bot:'ready',papers:true}) }
    if (['/api/read/providers','/api/read/settings','/api/write/projects'].includes(pathname)) return json([])
    const paper = papers.find(item => item.id === pathname.split('/').at(-2))
    if (paper && pathname.endsWith('/pdf')) return route.fulfill({body:pdf,contentType:'application/pdf'})
    if (paper && pathname.endsWith('/metadata')) return json(paper)
    if (paper && pathname.endsWith('/complete')) {
      if (paper === race) Object.assign(paper, missingBoth)
      return json(paper)
    }
    if (paper && pathname.endsWith('/summarize')) {
      submissions.push([paper.id,req.postDataJSON()])
      paper.noteState = 'waiting'
      return json({noteState:'waiting'})
    }
    if (req.method() !== 'GET') errors.push(pathname)
    return json({available:false})
  })
  const button = (name, scope = page) => scope.getByRole('button',{name,exact:true})
  const row = id => page.getByRole('option',{name:id+'.pdf'})
  const details = page.locator('.rl-details')
  const dialog = page.getByRole('dialog',{name:'补全论文信息'})
  const note = dialog.getByRole('checkbox',{name:'请小记整理论文'})
  const file = id => dialog.getByRole('checkbox',{name:id+'.pdf',exact:true})
  await page.clock.install()
  await page.goto(origin+'/?plugin=read')
  await page.locator('.rl-auto-summary:enabled').waitFor()
  await row('citations').getByText('待补引用').waitFor()
  await row('citations').click()
  await details.getByText('小记摘要 citations').waitFor()
  await details.getByText(/已在 Note 删除引用/).waitFor()
  await row('summary').click()
  await details.getByText('小记曾填入的摘要').waitFor()
  await button('更正发表来源').click()
  const editor = details.getByRole('textbox',{name:'期刊、会议名称或 DOI'})
  await editor.fill('尚未保存的刊名')
  const unchanged = page.waitForResponse('**/api/read/auto-summary')
  await page.clock.fastForward(4100)
  await unchanged
  assert.equal(lists, 1, '版本未变化时不重复加载文献库')
  Object.assign(summary, missingSummary, {abstract:null})
  noteRevision++
  await page.clock.fastForward(4100)
  await row('summary').getByText('待补摘要').waitFor()
  await row('summary').getByText('12 条引用').waitFor()
  await details.getByText(/已在 Note 删除摘要/).waitFor()
  assert.equal(await page.getByText(/小记曾填入的摘要/).count(), 0)
  assert.equal(await editor.inputValue(), '尚未保存的刊名')
  assert.ok(await editor.evaluate(el => el === document.activeElement))
  assert.equal(probes, 0)
  await button('取消',details).click()
  await button('补全论文信息').click()
  await dialog.getByText(/只补摘要，保留已有引用/).waitFor()
  assert.equal(await note.isChecked(), false)
  await button('开始补全',dialog).click()
  await dialog.getByText(/1 篇只缺摘要。.*未提交给小记/).waitFor()
  await button('关闭',dialog).click()
  await button('批量补全').click()
  await dialog.getByText('交给小记 2 篇，可能产生费用').waitFor()
  await file('ready').uncheck()
  await note.uncheck()
  Object.assign(both, missingBoth)
  Object.assign(race, missingCitations)
  noteRevision++
  await page.clock.fastForward(4100)
  await dialog.getByText('待补摘要和引用').waitFor()
  assert.equal(await file('ready').isChecked(), false)
  assert.equal(await note.isChecked(), false)
  await note.check()
  await dialog.getByText('交给小记 4 篇，可能产生费用').waitFor()
  await dialog.getByText(/为 1 篇论文生成中文摘要.*只补摘要.*为 2 篇已整理的论文补充引用/).waitFor()
  assert.deepEqual(submissions, [])
  await button('开始补全',dialog).click()
  await dialog.getByText(/已交给小记 3 篇/).waitFor()
  await button('关闭',dialog).click()
  await row('both').getByText('摘要 · Original abstract.').waitFor()
  assert.equal(await row('both').getByText(/小记摘要 both/).count(), 0)
  assert.deepEqual(submissions, [
    ['both',{confirm:true}], ['citations',{confirm:true,includeCitations:true}], ['summary',{confirm:true,summaryOnly:true}],
  ], '首页解析中缺失范围变化的论文不得扩大授权')
  await row('summary').getByText('等待小记').waitFor()
  Object.assign(summary, {noteState:'done',noteAbstract:'恢复的中文摘要'})
  delete summary.noteMissing
  await page.clock.fastForward(3100)
  await details.getByText('恢复的中文摘要').waitFor()
  assert.equal(await row('summary').getByText('待补摘要').count(), 0)
  await button('Write').click()
  await page.locator('.rl-library').waitFor({state:'hidden'})
  Object.assign(summary, missingBoth)
  await button('Read').click()
  await row('summary').getByText('待补摘要和引用').waitFor()
  assert.equal(await row('summary').getByText('12 条引用').count(), 0)
  await page.getByRole('switch',{name:'小记自动补全'}).click()
  await page.getByText(/2 篇在 Note 中删除过摘要或引用，需手动确认补全/).waitFor()
  Object.assign(summary, {noteState:'done',noteAbstract:'手动恢复摘要',citationCount:12})
  delete summary.noteMissing
  noteRevision++
  await page.clock.fastForward(4100)
  await page.getByText(/1 篇在 Note 中删除过摘要或引用，需手动确认补全/).waitFor()
  await page.keyboard.press('Escape')
  await details.getByText('手动恢复摘要').waitFor()
  assert.equal(submissions.length, 3)
  assert.deepEqual(errors, [])
})

test('Read 期刊评级从配置到查询、纠正、筛选、自动导入和清除', { timeout: 80000 }, async t => {
  const { page, origin } = await libraryPage(t)
  const errors = [], calls = []
  const initialRead = Promise.withResolvers()
  let reads = 0, cacheCount = 0
  const settings = { configured:false, revision:'0', automatic:false, selectedMetrics:defaults }
  const configuration = () => ({...settings, cacheCount, metricOptions:standardOptions})
  const pdf = samplePDF('Metrics')
  const make = id => ({ id, name:id+'.pdf', kind:'pdf', parentId:null, deleted:false, size:pdf.length,
    title:'Scientific visualization in the classroom', author:'J. Chen', year:'2025', pages:12,
    modified:'2026-10-05T00:00:00Z', abstract:'Sample abstract' })
  const papers = [make('alpha'),make('beta')]
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const r = route.request()
    const { pathname:p, origin:host } = new URL(r.url())
    const json = (value, status = 200) => route.fulfill({json:value, status})
    if (host !== origin) { errors.push('external request'); return route.abort() }
    if (!p.startsWith('/api/')) return route.continue()
    if (p === '/api/read/auto-summary') return json({enabled:false, available:false, changed:false})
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
    if (p === '/api/read/easyscholar/settings') {
      if (++reads === 1) {
        await initialRead.promise
        return json({detail:'Not Found'}, 404)
      }
      return json(configuration())
    }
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
        settings.selectedMetrics = body.selectedMetrics
      } else if (p.endsWith('/clear') || p.endsWith('/clear-cache')) {
        for (const paper of papers) delete paper.rating
        cacheCount = 0
        if (p.endsWith('/clear')) settings.configured = settings.automatic = false
      } else {
        errors.push(p)
        return route.abort()
      }
      settings.revision = String(Number(settings.revision) + 1)
      return json(configuration())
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
      cacheCount++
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
  // A new desktop can reuse the running workspace while its Read worker is still old.
  await form.getByText('正在读取配置…').waitFor()
  assert.equal(await key.isEditable(), true)
  await key.click()
  await page.keyboard.type('demo-')
  assert.equal(await button('保存',form).isDisabled(), true)
  initialRead.resolve()
  await form.getByText(/当前 Read 后台不支持期刊评级/).waitFor()
  await page.keyboard.insertText('secret')
  assert.equal(await key.inputValue(), 'demo-secret')
  assert.equal(await button('测试连接',form).isDisabled(), true)
  await button('重新读取配置',form).click()
  await form.getByRole('checkbox', { name:'自动查询期刊评级' }).waitFor()
  await page.locator('[data-guide="read.easyscholar"]').getByText('未配置', { exact:true }).waitFor()
  assert.equal(await key.inputValue(), 'demo-secret')
  assert.equal(await key.getAttribute('type'), 'password')
  assert.equal(await form.getByRole('link',{name:'申请 API Key'}).getAttribute('href'),'https://www.easyscholar.cc/console/user/open')
  assert.equal(await form.getByRole('button', {name:'同步指标'}).count(), 0)
  await button('测试连接',form).click()
  await form.getByText('测试成功').waitFor()
  assert.equal(settings.configured,false)
  await button('保存',form).click()
  await form.getByText(/已保存/).waitFor()
  assert.deepEqual(settings.selectedMetrics, defaults)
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
  await button('管理密钥').click()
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
  await button('管理密钥').click()
  await form.getByRole('button',{name:/清除缓存/}).click()
  await button('确认清除',form).click()
  await form.getByText('已清除评级缓存。').waitFor()
  assert.equal(cacheCount, 0)
  assert.equal(settings.configured, true)
  await button('清除配置',form).click()
  await button('确认清除',form).click()
  await form.getByText(/已清除密钥/).waitFor()
  await close()
  await button('配置 easyScholar').waitFor()
  // Settings keeps its example labels in the closed dialog; no cached
  // results should survive in either the library or the details pane.
  assert.equal(await page.locator('.rl-library .rl-badges').count(), 0)
  assert.equal(await report.locator('.rl-badges').count(), 0)
  assert.deepEqual(errors,[])
})

test('Read 评级默认显示内置及已选项，按需同步扩展项，预览、取消和保存不额外查询', { timeout: 60000 }, async t => {
  const { page, origin } = await libraryPage(t)
  const errors = [], saves = []
  let syncs = 0
  const retained = {key:'fieldX2026', label:'fieldX2026', category:'publication'}
  const synced = {key:'custom:6bbb1a20a27227c2d5ac4dbdf5bb153a', label:'自定义 · SUFE',
    aliases:['上海财经大学','上财'], category:'custom', school:true}
  const schools = {fdu:'复旦大学', sjtu:'上海交通大学', zju:'浙江大学', nju:'南京大学', ruc:'中国人民大学',
    xmu:'厦门大学', swufe:'西南财经大学', xdu:'西安电子科技大学', uibe:'对外经济贸易大学'}
  const metricOptions = [
    ...standardOptions,
    {key:'sciUpSmall', label:'中科院小类', category:'publication', aliases:['中科院升级版小类分区']},
    ...Object.entries(schools).map(([key, label]) => ({key, label, category:'school'})),
    {key:'cpu', label:'中国药科大学', category:'school', aliases:['中国药大','药大']},
  ]
  const metrics = [
    {key:'ccf', label:'CCF', value:'A'}, {key:'uibe', label:'对外经济贸易大学', value:'B'},
    {key:'zju', label:'浙江大学', value:'A'}, {key:'sjtu', label:'上海交通大学', value:'一级'},
    {key:synced.key, label:synced.label, value:'A类'},
  ]
  const ratingPreview = {publication:'ICLR', year:'2024', metrics}
  const settings = {configured:true, revision:'0', automatic:true, selectedMetrics:[...defaults, retained.key]}
  const pdf = samplePDF('Conference paper')
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const req = route.request()
    const { pathname, origin:host } = new URL(req.url())
    if (host !== origin) { errors.push('external request'); return route.abort() }
    if (!pathname.startsWith('/api/')) return route.continue()
    const json = value => route.fulfill({json:value})
    // The cached paper has a custom rank. Its definition is not in the
    // selectable catalog until the user explicitly requests a sync.
    const settingsResponse = (sync = false) => json({...settings, cacheCount:1, ratingPreview,
      metricOptions:metricOptions.concat([retained, synced].filter(item => sync || settings.selectedMetrics.includes(item.key)))})
    if (pathname === '/api/read/easyscholar/sync' && req.method() === 'POST') {
      assert.equal(req.headers()['x-yy-action'], '1')
      assert.deepEqual(req.postDataJSON(), {revision:settings.revision})
      syncs++
      return settingsResponse(true)
    }
    if (pathname === '/api/read/easyscholar/save' && req.method() === 'POST') {
      const body = req.postDataJSON()
      assert.equal(req.headers()['x-yy-action'], '1')
      assert.equal(body.revision, settings.revision)
      assert.equal(body.key, undefined)
      assert.equal(body.automatic, true)
      saves.push(body.selectedMetrics)
      settings.selectedMetrics = body.selectedMetrics
      settings.revision = String(saves.length)
      return settingsResponse()
    }
    if (req.method() !== 'GET' || pathname.endsWith('/rating') || pathname.endsWith('/sync')) {
      errors.push(pathname)
      return route.abort()
    }
    if (pathname === '/api/read/easyscholar/settings') return settingsResponse()
    if (pathname === '/api/read/auto-summary') return json({enabled:false, available:false, changed:false})
    if (pathname === '/api/read/providers' || pathname === '/api/read/settings') return json([])
    if (pathname === '/api/read/items') return json([{
      id:'tabr', name:'TabR.pdf', kind:'pdf', parentId:null, deleted:false, size:pdf.length, inspected:true,
      year:'2024', pages:12, modified:'2026-10-05T00:00:00Z', abstract:'Conference paper abstract.',
      // The cached result expires while the picker is open. A display-only
      // save must not schedule a new automatic lookup, even in that case.
      rating:{...settings, publication:'ICLR', checked:'2026-12-26T00:00:00Z', stale:saves.length > 0, metrics},
    }])
    if (pathname.endsWith('/pdf')) return route.fulfill({body:pdf, contentType:'application/pdf'})
    return json({available:false})
  })
  const button = name => page.getByRole('button', {name, exact:true})
  const form = page.getByRole('form', {name:'easyScholar 配置'})
  const check = name => form.getByRole('checkbox', {name, exact:true})
  const tab = name => form.getByRole('tab', {name, exact:true})
  const search = form.getByRole('searchbox', {name:'搜索指标、学校名称或缩写'})
  const preview = form.getByRole('group', {name:'列表预览'})
  const paper = page.getByRole('option', {name:'TabR.pdf'})
  const details = page.locator('.rl-rating')
  const common = ['影响因子 IF','JCR 分区','中科院分区','CCF']
  const save = async () => {
    await form.getByRole('button', {name:'保存', exact:true}).click()
    await form.getByText(/已保存/).waitFor()
    await button('关闭设置').click()
  }
  await page.goto(origin+'/?plugin=read')
  await paper.click()
  await details.getByText('对外经济贸易大学 B').waitFor()
  assert.deepEqual(await paper.locator('.rl-badges > *').allTextContents(), ['CCF A'])
  await button('期刊评级设置').click()
  await button('管理密钥').waitFor()
  const future = '更多高校和自定义数据集将在后续版本中陆续支持。'
  await form.getByText('默认显示 easyScholar 内置指标。' + future, {exact:true}).waitFor()
  assert.deepEqual(await form.getByRole('tab').allTextContents(), ['全部','期刊与会议','高校评级','自定义'])
  assert.equal(await form.getByRole('link', {name:'数据集市场'}).getAttribute('href'),
    'https://www.easyscholar.cc/console/rank/market')
  assert.ok(await button('同步指标').isEnabled())
  assert.equal(await form.locator('.rs-market').count(), 0)
  assert.equal(await form.getByText(/市场检索词|上海财经大学|Scopus/).count(), 0)
  for (const name of common) assert.ok(await check(name).isChecked())
  for (const name of ['五年 IF','JCI','EI','CSSCI','对外经济贸易大学']) assert.equal(await check(name).isChecked(), false)
  assert.equal(await tab('高校评级').getAttribute('aria-selected'), 'true')
  await preview.getByText('CCF A').waitFor()
  assert.equal(await preview.getByText('对外经济贸易大学 B').count(), 0)
  for (const [width, colorScheme] of [[1440,'light'], [1024,'light'], [768,'dark'], [320,'light']]) {
    await page.emulateMedia({colorScheme})
    await page.setViewportSize({width, height:820})
    assert.ok(await form.evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
      el.getBoundingClientRect().right <= innerWidth + 1), '评级选项不应超出窗口 ' + width)
    if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/ratings-options-' + width + '.png'})
  }
  await page.setViewportSize({width:1440, height:880})
  await tab('自定义').click()
  await form.getByRole('tabpanel').getByText('暂未收到此类指标', {exact:true}).waitFor()
  assert.equal(await form.getByText(future).count(), 1)
  assert.equal(await form.getByRole('tabpanel').getByRole('checkbox').count(), 0)
  await tab('高校评级').click()
  await search.fill('JCR')
  await form.getByText('上方常用指标中有 1 项匹配').waitFor()
  await search.fill('上财')
  await form.getByText('当前分类下没有匹配的指标', {exact:true}).waitFor()
  assert.equal(await form.getByRole('tabpanel').getByRole('checkbox').count(), 0)
  assert.equal(await form.getByText('上海财经大学').count(), 0)
  await search.fill('中国药大')
  assert.equal(await check('中国药科大学').isChecked(), false)
  await search.fill('中科院升级版小类分区')
  await form.getByRole('button', { name:'在「全部」查看 1 项结果' }).click()
  assert.equal(await tab('全部').getAttribute('aria-selected'), 'true')
  assert.equal(await check('中科院小类').isChecked(), false)
  await search.clear()
  await check(retained.label).uncheck()
  await check('CCF').uncheck()
  await preview.getByText('该文献暂无匹配标签').waitFor()
  await tab('高校评级').click()
  await search.fill('UIBE')
  await search.press('Enter')
  assert.equal(await check('浙江大学').count(), 0)
  await check('对外经济贸易大学').check()
  await preview.getByText('对外经济贸易大学 B').waitFor()
  await search.fill('浙江')
  await check('浙江大学').check()
  await search.press('Escape')
  assert.equal(await search.inputValue(), '')
  assert.ok(await check('对外经济贸易大学').isChecked())
  await form.getByRole('button', {name:'取消', exact:true}).click()
  await form.waitFor({state:'hidden'})
  assert.equal(saves.length, 0)
  await page.locator('[data-guide="read.easyscholar"] summary').click()
  assert.equal(await check('浙江大学').isChecked(), false)
  assert.equal(await check('对外经济贸易大学').isChecked(), false)
  assert.ok(await check('CCF').isChecked())
  await tab('高校评级').press('Home')
  assert.equal(await tab('全部').getAttribute('aria-selected'), 'true')
  assert.ok(await check(retained.label).isChecked())
  await check(retained.label).uncheck()
  await check('对外经济贸易大学').check()
  await search.fill('上财')
  await form.getByText('当前分类下没有匹配的指标', {exact:true}).waitFor()
  assert.equal(await check(synced.label).count(), 0)
  assert.equal(syncs, 0)
  await button('同步指标').click()
  await form.getByText('同步完成，新增 1 项可选指标。').waitFor()
  assert.equal(syncs, 1)
  assert.equal(await search.inputValue(), '上财')
  assert.equal(await check(synced.label).isChecked(), false)
  await tab('高校评级').click()
  await check(synced.label).check()
  await tab('自定义').click()
  assert.ok(await check(synced.label).isChecked())
  await check(synced.label).uncheck()
  await search.clear()
  await tab('全部').click()
  assert.equal(await check(retained.label).isChecked(), false)
  assert.ok(await check('对外经济贸易大学').isChecked())
  await tab('全部').press('ArrowRight')
  assert.equal(await tab('期刊与会议').getAttribute('aria-selected'), 'true')
  await check('中科院小类').check()
  await tab('期刊与会议').press('End')
  assert.equal(await tab('自定义').getAttribute('aria-selected'), 'true')
  await tab('自定义').press('ArrowLeft')
  assert.equal(await tab('高校评级').getAttribute('aria-selected'), 'true')
  await check('浙江大学').check()
  await check('上海交通大学').check()
  await tab('自定义').click()
  await check(synced.label).check()
  await tab('全部').click()
  await search.fill('sciupsmall')
  assert.ok(await check('中科院小类').isChecked())
  await search.clear()
  const expectedBadges = ['CCF A','对外经济贸易大学 B','浙江大学 A','+2']
  const overflow = '上海交通大学 一级\n自定义 · SUFE A类'
  assert.deepEqual(await preview.locator('.rl-badges > *').allTextContents(), expectedBadges)
  assert.equal(await preview.getByText('+2', {exact:true}).getAttribute('title'), overflow)
  await save()
  assert.deepEqual(saves[0], [...defaults,'uibe','sciUpSmall','zju','sjtu',synced.key])
  await paper.getByText('对外经济贸易大学 B').waitFor()
  assert.deepEqual(await paper.locator('.rl-badges > *').allTextContents(), expectedBadges)
  assert.equal(await paper.getByText('+2', {exact:true}).getAttribute('title'), overflow)
  await details.getByText('上海交通大学 一级').waitFor()
  await details.getByText('自定义 · SUFE A类').waitFor()
  await button('期刊评级设置').click()
  await check('对外经济贸易大学').waitFor()
  assert.ok(await check('对外经济贸易大学').isChecked())
  await tab('全部').click()
  assert.equal(await check(retained.label).count(), 0)
  assert.ok(await check('中科院小类').isChecked())
  assert.ok(await check(synced.label).isChecked())
  await button('恢复默认').click()
  assert.equal(await check(synced.label).isChecked(), false)
  assert.equal(await check('中科院小类').isChecked(), false)
  assert.equal(await check('对外经济贸易大学').isChecked(), false)
  assert.equal(await preview.getByText('对外经济贸易大学 B').count(), 0)
  await save()
  assert.deepEqual(saves[1], defaults)
  await paper.getByText('对外经济贸易大学 B').waitFor({state:'hidden'})
  assert.deepEqual(await paper.locator('.rl-badges > *').allTextContents(), ['CCF A'])
  await details.getByText('对外经济贸易大学 B').waitFor()
  await button('期刊评级设置').click()
  await tab('自定义').click()
  await form.getByText('暂未收到此类指标').waitFor()
  assert.equal(await check(synced.label).count(), 0)
  for (const name of common) await check(name).uncheck()
  await preview.getByText('不显示评级标签').waitFor()
  await save()
  assert.deepEqual(saves[2], [])
  await paper.locator('.rl-badges').waitFor({state:'detached'})
  await details.getByText('CCF A').waitFor()
  await page.waitForTimeout(500) // Allow the 400 ms automatic lookup timer to fire.
  assert.equal(syncs, 1)
  assert.deepEqual(errors, [])
})

test('Read 旧论文自动补全首页，批量操作按勾选派单并同步未选中行', { timeout: 45000 }, async t => {
  const { page, origin } = await libraryPage(t)
  const pdf = samplePDF('Abstract')
  const errors = [], scans = [], lookups = [], submissions = []
  let hostReady = false
  const papers = ['archived', 'pending'].map(id => ({
    id, name:id+'.pdf', kind:'pdf', parentId:null, deleted:false, size:pdf.length,
    title:null, author:null, year:null, pages:1, inspected:false, noteState:null,
    modified:'2026-10-05T00:00:00Z', abstract:null,
    rating:{configured:true, revision:'42', automatic:true, selectedMetrics:defaults},
  }))
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const req = route.request()
    const { pathname, origin:host } = new URL(req.url())
    const json = value => route.fulfill({json:value})
    if (host !== origin) { errors.push('external request'); return route.abort() }
    if (!pathname.startsWith('/api/')) return route.continue()
    if (pathname === '/api/read/auto-summary') return json({enabled:false, available:hostReady, changed:false})
    if (pathname === '/api/read/items') return json(papers)
    if (pathname === '/api/read/paper-subscription') return hostReady ? json({available:true})
      : route.fulfill({status:404,json:{detail:'Not Found'}})
    if (pathname === '/api/read/providers' || pathname === '/api/read/settings') return json([])
    const paper = papers.find(it => it.id === pathname.split('/').at(-2))
    if (!paper) return json({available:false})
    const { id } = paper
    if (pathname.endsWith('/pdf')) return route.fulfill({body:pdf, contentType:'application/pdf'})
    if (pathname.endsWith('/metadata')) {
      const {title, author, year, abstract, modified, noteState, noteAbstract, citationCount} = paper
      return json({id, title, author, year, abstract, modified, noteState, noteAbstract, citationCount})
    }
    assert.equal(req.method(), 'POST')
    assert.equal(req.headers()['x-yy-action'], '1')
    if (pathname.endsWith('/complete')) {
      scans.push(id)
      paper.inspected = true
      if (id === 'archived') {
        paper.abstract = 'Original English abstract.'
        paper.year = '2024'
        paper.rating.publication = 'ICLR'
      }
      return json(paper)
    }
    if (pathname.endsWith('/rating')) {
      lookups.push(id)
      assert.equal(paper.inspected, true)
      return json(Object.assign(paper.rating, {checked:'2026-12-26T00:00:00Z',
        metrics:[{key:'ccf',label:'CCF',value:'A'}]}))
    }
    if (pathname.endsWith('/summarize')) {
      assert.deepEqual(req.postDataJSON(), { confirm:true })
      submissions.push(id)
      paper.noteState = 'waiting'
      return json({noteState:paper.noteState})
    }
    return json({available:false})
  })
  const button = (name, scope = page) => scope.getByRole('button',{name,exact:true})
  const dialog = page.getByRole('dialog',{name:'补全论文信息'})
  const archived = page.getByRole('option',{name:'archived.pdf'})
  const pending = page.getByRole('option',{name:'pending.pdf'})
  await page.setViewportSize({width:960,height:760})
  await page.goto(origin+'/?plugin=read')
  await archived.click()
  await archived.getByText('ICLR · 2024').waitFor()
  await archived.getByText('CCF A').waitFor()
  await archived.getByText('摘要 · Original English abstract.', {exact:true}).waitFor()
  assert.equal(await page.locator('.rl-details').isVisible(),false)
  await button('显示详情').click()
  await page.locator('.rl-details .rl-abstract').getByText('Original English abstract.',{exact:true}).waitFor()
  await button('收起详情').click()
  await page.setViewportSize({width:1440,height:880})
  await button('显示详情').click()
  assert.ok(await archived.locator('.rl-venue-name').evaluate(el => el.scrollWidth <= el.clientWidth))
  await page.getByText('Original English abstract.',{exact:true}).waitFor()
  assert.deepEqual(scans, ['archived'])
  assert.deepEqual(submissions, [])
  if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/paper-completion.png'})
  await button('补全论文信息').click()
  const note = dialog.getByRole('checkbox',{name:'请小记整理论文'})
  await dialog.getByText(/主服务未加载小记补全功能/).waitFor()
  assert.equal(await note.isDisabled(),true)
  assert.equal(await note.isChecked(),false)
  await button('取消',dialog).click()
  hostReady = true
  await button('批量补全').click()
  await dialog.getByLabel('archived.pdf').uncheck()
  await dialog.getByLabel('查询 easyScholar 期刊评级').uncheck()
  await dialog.getByText(/论文内容将发送给小记使用的模型，可能产生费用/).waitFor()
  await dialog.getByText(/生成中文摘要、论文笔记和引用/).waitFor()
  await dialog.getByText(/每篇论文的引用汇总在 Note「引用」下的一份笔记中/).waitFor()
  assert.equal(await note.isChecked(), true)
  await dialog.getByText('交给小记 1 篇，可能产生费用').waitFor()
  if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/paper-batch.png'})
  await button('开始补全',dialog).click()
  await dialog.getByText(/已检查 1 \/ 1 篇/).waitFor()
  await dialog.getByText(/已交给小记 1 篇/).waitFor()
  await button('关闭',dialog).click()
  await pending.getByText('等待小记').waitFor()
  papers[1].noteState = 'running'
  await pending.getByText('小记分析中').waitFor()
  papers[1].noteState = 'done'
  papers[1].abstract = 'Another original abstract.'
  papers[1].noteAbstract = '小记补全的摘要'
  papers[1].citationCount = 108
  await pending.getByText('小记分析中').waitFor({state:'hidden'})
  await pending.getByText('108 条引用', {exact:true}).waitFor()
  await pending.click()
  await page.getByText('小记已整理').waitFor()
  await page.locator('.rl-details').getByText('108 条引用，可在 Note 的「引用」目录查看。', {exact:true}).waitFor()
  await page.getByText('小记补全的摘要',{exact:true}).waitFor()
  await page.getByText('Another original abstract.',{exact:true}).waitFor()
  assert.deepEqual(scans, ['archived','pending'])
  assert.deepEqual(lookups, ['archived'])
  assert.deepEqual(submissions, ['pending'])
  assert.deepEqual(errors, [])
})

test('只选一篇补引用也要等小记就绪，重试后即使首页解析失败仍能提交', { timeout: 35000 }, async t => {
  const { page, origin } = await libraryPage(t)
  const paper = { id:'old', name:'old.pdf', kind:'pdf', parentId:null, deleted:false, size:1500, inspected:true,
    noteState:'done', noteAbstract:'已有摘要', citationCount:null, modified:'2026-12-01T00:00:00Z' }
  const probe = Promise.withResolvers()
  const writes = [], errors = []
  let online = false, subscribed = false
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const request = route.request()
    const { pathname, origin:host } = new URL(request.url())
    if (host !== origin) return route.abort()
    if (!pathname.startsWith('/api/')) return route.continue()
    const json = value => route.fulfill({json:value})
    if (request.method() !== 'GET') writes.push([pathname,request.postDataJSON()])
    if (pathname === '/api/read/auto-summary') return json({enabled:false,available:subscribed,changed:false})
    if (pathname === '/api/read/items') return json([paper])
    if (pathname === '/api/read/providers' || pathname === '/api/read/settings') return json([])
    if (pathname === '/api/read/paper-subscription') {
      await probe.promise
      return json({available:subscribed})
    }
    if (pathname === '/api/note/agent/paper-status') {
      subscribed = online
      return json({bot:online ? 'ready' : 'unavailable', papers:true})
    }
    if (pathname.endsWith('/complete')) return route.fulfill({status:500,json:{detail:'无法识别首页'}})
    if (pathname.endsWith('/summarize')) {
      paper.noteState = 'waiting'
      return json({noteState:'waiting'})
    }
    if (pathname.endsWith('/metadata')) return json(paper)
    return json({available:false})
  })
  await page.goto(origin+'/?plugin=read')
  await page.getByRole('button',{name:'批量补全'}).click()
  const dialog = page.getByRole('dialog',{name:'补全论文信息'})
  const start = dialog.getByRole('button',{name:'开始补全'})
  const note = dialog.getByRole('checkbox',{name:'请小记整理论文'})
  await dialog.getByText(/正在检查小记订阅/).waitFor()
  assert.ok(await note.isChecked())
  assert.ok(await start.isDisabled())
  probe.resolve()
  await dialog.getByText(/请在 Agent 启动 Orca 后台/).waitFor()
  assert.ok(await start.isDisabled())
  await note.uncheck()
  assert.ok(await start.isEnabled())
  await note.check()
  assert.ok(await start.isDisabled())
  online = true
  await dialog.getByRole('button',{name:'重新检测小记'}).click()
  await dialog.getByText('交给小记 1 篇，可能产生费用').waitFor()
  assert.deepEqual(writes, [])
  await start.click()
  await dialog.getByText(/已交给小记 1 篇/).waitFor()
  await dialog.getByText(/首页识别失败/).waitFor()
  assert.deepEqual(writes, [
    ['/api/read/items/old/complete',{}],
    ['/api/read/items/old/summarize',{confirm:true,includeCitations:true}],
  ])
  assert.deepEqual(errors, [])
})

test('批量补全默认请小记补引用，保留已齐全的论文和入口，执行时跳过', { timeout: 45000 }, async t => {
  const {page, origin} = await libraryPage(t)
  const pdf = samplePDF('Evidence')
  const errors = [], submissions = [], scans = []
  const papers = ['first','second','third','excluded','ready','race'].map(id => ({
    id, name:id+'.pdf', kind:'pdf', parentId:null, deleted:false, size:pdf.length, inspected:true,
    noteState:'done', noteAbstract:'原有中文摘要', abstract:'Original abstract.', modified:'2026-10-05T00:00:00Z',
    citationCount:id === 'ready' ? 2 : id === 'first' ? undefined : null,
  }))
  let probes = 0
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const req = route.request()
    const {pathname, origin:host} = new URL(req.url())
    const json = value => route.fulfill({json:value})
    if (host !== origin) { errors.push('external request'); return route.abort() }
    if (!pathname.startsWith('/api/')) return route.continue()
    if (pathname === '/api/read/auto-summary') return json({enabled:true, available:true, changed:false})
    if (pathname === '/api/read/items') return json(papers)
    if (pathname === '/api/read/providers' || pathname === '/api/read/settings') return json([])
    if (pathname === '/api/read/paper-subscription') { probes++; return json({available:true}) }
    const paper = papers.find(item => item.id === pathname.split('/').at(-2))
    if (paper && pathname.endsWith('/pdf')) return route.fulfill({body:pdf,contentType:'application/pdf'})
    if (paper && pathname.endsWith('/metadata')) return json(paper)
    if (paper && pathname.endsWith('/complete')) {
      scans.push(paper.id)
      if (paper.id === 'race') paper.citationCount = 1
      return json(paper)
    }
    if (paper && pathname.endsWith('/summarize')) {
      assert.equal(req.method(), 'POST')
      assert.equal(req.headers()['x-yy-action'], '1')
      assert.deepEqual(req.postDataJSON(), {confirm:true, includeCitations:true})
      submissions.push(paper.id)
      paper.noteState = 'waiting'
      return json({noteState:'waiting'})
    }
    if (req.method() !== 'GET') { errors.push(pathname); return route.abort() }
    return json({available:false})
  })
  const row = id => page.getByRole('option', {name:id+'.pdf'})
  const dialog = page.getByRole('dialog', {name:'补全论文信息'})
  const details = page.locator('.rl-details')
  const button = name => page.getByRole('button', {name,exact:true})
  const note = dialog.getByRole('checkbox', {name:'请小记整理论文'})
  const file = id => dialog.getByRole('checkbox', {name:id+'.pdf',exact:true})
  const finish = async text => {
    await button('开始补全').click()
    await dialog.getByRole('status').filter({hasText:/已检查/}).waitFor()
    if (text) await dialog.getByText(text).waitFor()
    await button('关闭').click()
  }
  await page.goto(origin+'/?plugin=read')
  await row('ready').click()
  await details.getByText(/2 条引用，可在 Note 的「引用」目录查看/).waitFor()
  await button('补全论文信息').click()
  await dialog.getByText(/本次将跳过全部所选论文/).waitFor()
  await finish(/1 篇摘要和引用已齐全，已跳过/)
  await row('ready').click({button:'right'})
  await page.getByRole('menuitem', {name:'补全论文信息'}).waitFor()
  await page.keyboard.press('Escape')
  assert.equal(probes, 0)
  assert.deepEqual(scans, [])
  await row('first').click()
  await details.getByText(/勾选小记补充引用/).waitFor()
  await button('补全论文信息').click()
  await dialog.getByText(/为 1 篇已整理的论文补充引用/).waitFor()
  assert.equal(await note.isChecked(), false)
  await finish(/1 篇只缺引用。.*未提交给小记/)
  await button('补全论文信息').click()
  await note.check()
  await button('取消').click()
  await button('补全论文信息').click()
  await dialog.getByText(/论文内容将发送给小记使用的模型，可能产生费用/).waitFor()
  assert.equal(await note.isChecked(), false)
  assert.deepEqual(submissions, [])
  await note.check()
  await finish(/已交给小记 1 篇/)
  await row('first').getByText('等待小记').waitFor()
  await details.getByText('原有中文摘要').waitFor()
  assert.deepEqual(submissions, ['first'])
  await button('批量补全').click()
  assert.equal(await file('ready').getAttribute('aria-description'), '已齐全 · 2 条引用')
  await dialog.getByText('已选 6 / 6 篇').waitFor()
  await file('excluded').uncheck()
  await file('third').uncheck()
  await dialog.getByText(/为 2 篇已整理的论文补充引用/).waitFor()
  assert.ok(await note.isChecked())
  await file('third').check()
  assert.ok(await note.isChecked(), '勾选论文后不能丢失小记开关')
  await dialog.getByText(/为 3 篇已整理的论文补充引用/).waitFor()
  await dialog.getByText('交给小记 3 篇，可能产生费用').waitFor()
  await finish(/2 篇摘要和引用已齐全，已跳过/)
  assert.deepEqual(submissions, ['first','second','third'])
  assert.ok(!scans.includes('ready'))
  await row('race').getByText('1 条引用').waitFor()
  // An open picker preserves rows and selections, updating just the badge.
  await button('批量补全').click()
  await dialog.getByText('已选 6 / 6 篇').waitFor()
  assert.equal(await file('race').getAttribute('aria-description'), '已齐全 · 1 条引用')
  await note.uncheck()
  Object.assign(papers[0], {noteState:'done', citationCount:108})
  await dialog.getByText('已齐全 · 108 条引用').waitFor()
  assert.ok(await file('first').isChecked())
  assert.equal(await note.isChecked(), false)
  await dialog.getByLabel('全选').uncheck()
  await file('excluded').check()
  assert.equal(await note.isChecked(), false, '显式取消小记后，重新选择论文不覆盖用户意愿')
  await finish(/本次未提交给小记/)
  await row('first').getByText('108 条引用', {exact:true}).waitFor()
  await details.getByText('108 条引用，可在 Note 的「引用」目录查看。', {exact:true}).waitFor()
  await details.getByText('原有中文摘要').waitFor()
  await button('批量补全').click()
  for (const id of ['ready','first','race']) assert.equal(await file(id).count(), 1)
  await dialog.getByText('已选 6 / 6 篇').waitFor()
  await dialog.getByText(/为 1 篇已整理的论文补充引用/).waitFor()
  await button('取消').click()
  assert.deepEqual(submissions, ['first','second','third'])
  await row('excluded').click()
  await details.getByText(/勾选小记补充引用/).waitFor()
  await page.getByRole('searchbox',{name:'搜索文献',exact:true}).fill('ready.pdf')
  const priorScans = scans.slice(), priorProbes = probes
  await button('批量补全').click()
  await dialog.getByText('已选 1 / 1 篇').waitFor()
  assert.ok(await note.isChecked())
  await note.uncheck()
  await note.check()
  await finish(/1 篇摘要和引用已齐全，已跳过/)
  assert.deepEqual(scans, priorScans)
  assert.equal(probes, priorProbes)
  assert.deepEqual(submissions, ['first','second','third'])
  assert.deepEqual(errors, [])
})
