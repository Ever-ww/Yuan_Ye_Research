import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'

const root = resolve(import.meta.dirname, '../../frontend/src')
const origin = 'http://127.0.0.1:5173'

async function fixture(t,initialProgress={}) {
  const [bundle] = await build({
    configFile:false, logLevel:'silent',
    build:{write:false, lib:{entry:join(root,'plugins/skills/manifest.ts'), name:'SkillPlugin', formats:['iife']}},
  })
  const browser = await chromium.launch({executablePath:process.env.YY_TEST_CHROMIUM || undefined})
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:1350,height:850}, serviceWorkers:'block', timezoneId:'Asia/Shanghai'})
  page.setDefaultTimeout(6000)
  const errors = [], calls = []
  const activity = {clears:0,tests:0,sync:[],downloads:[],holdSync:false}
  const progress = {running:false,done:0,total:0,found:0,errors:[],message:'',...initialProgress}
  const retryAt = '2030-12-09T09:00:00Z'
  const settings = { topics:['research','science'], keywords:['academic'], autoSync:false,
    catalogRepo:'',catalogCount:0,catalogAuto:true,catalogUpdatedAt:'',
    syncTime:'09:00', hasToken:false, checkUpdates:true, sort:'stars' }
  const limit = () => ({tokenRequired:!settings.hasToken,retryAt,detail:'GitHub 已限流。'})
  const skill = {id:'e'.repeat(32), name:'Academic Research', repo:'example/academic', path:'SKILL.md',commit:'d'.repeat(40),
    category:'论文写作', description:'写作与审校', topics:['science'], branch:'main', stars:7}
  const marker = 'example_test_marker'
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*', route=>{
    const request = route.request(), url = new URL(request.url())
    const json = data=>route.fulfill({status:200,json:data})
    if (url.href===origin+'/') return route.fulfill({contentType:'text/html',body:
      '<!doctype html><html lang="zh"><body class="yy-shell"><main class="workspace">' +
      '<section id="panel" class="plugin-panel"></section><dialog id="yy-settings">' +
      '<div class="settings-content"></div></dialog></main>'})
    if (url.origin===origin) {
      if (request.method()==='GET') {
        switch (url.pathname) {
          case '/api/skills/settings': return json(settings)
          case '/api/skills/agent/catalog': return json({state:'missing', models:[], hint:'请先创建小技。'})
          case '/api/skills/library/bot-skills': return json({finder:{state:'missing'}})
          case '/api/skills/library/bot-bindings':
            assert.equal(url.searchParams.get('bot'), 'finder')
            return json({items:[{name:'search-papers',version:'a'.repeat(64),available:true},
              {name:'broken-copy',version:'b'.repeat(64),available:false}]})
          case '/api/skills/library': return json({items:[], directory:'D:/example/library'})
          case '/api/skills/library/directory': return json({directory:'D:/example/library'})
          case '/api/skills/sync': return json(progress)
          case '/api/yy/services/read': return json({state:'stopped'})
          case '/api/skills/catalog': {
            const params = Object.fromEntries(url.searchParams)
            calls.push(params)
            return json({items:[skill],total:15, page:Number(params.page), size:Number(params.size)})
          }
          case '/api/skills/catalog/'+skill.id: return json({...skill,...limit(),readmeError:limit().detail,
            readme:'', readmePath:'README.md', text:'name: test',files:['SKILL.md','example.txt']})
          case '/api/skills/catalog/'+skill.id+'/file': return route.fulfill({status:429,json:limit()})
        }
      } else {
        if (request.headers()['x-yy-action']!=='1') errors.push('missing YY action')
        if (url.pathname==='/api/skills/settings' && request.method()==='PATCH') {
          const {token,...rest} = request.postDataJSON()
          if (token!==undefined) settings.hasToken = Boolean(token)
          Object.assign(settings, rest)
          return json(settings)
        }
        if (url.pathname==='/api/skills/test') {
          if (request.postDataJSON().token===marker) activity.tests++
          return json({remaining:31})
        }
        if (url.pathname==='/api/skills/cache/clear') {
          activity.clears++
          return json({cleared:4})
        }
        if (url.pathname==='/api/skills/library/github') {
          activity.downloads.push(request.postDataJSON())
          return route.fulfill({status:429,json:limit()})
        }
        if (url.pathname==='/api/skills/sync') {
          const body = request.postDataJSON()
          activity.sync.push(body)
          if (body.shared) {
            if (activity.failSync) return route.fulfill({status:429,json:limit()})
            if (activity.holdSync) {
              Object.assign(progress,{running:true,shared:true,message:'正在检查公共索引…'})
              return json(progress)
            }
            settings.catalogCount = 42
            settings.catalogUpdatedAt = '2026-12-04T00:00:00Z'
            return json({...progress,shared:true,lastSync:settings.catalogUpdatedAt,message:'公共索引已更新'})
          }
          if (body.query) return route.fulfill({status:429,json:limit()})
          return json({...progress,errors:['达到额度'],nextRetry:retryAt,message:'补充采集已暂停',
            tokenRequired:!settings.hasToken,shared:false})
        }
      }
    }
    errors.push(request.method()+' '+url.pathname)
    return route.abort()
  })
  await page.goto(origin)
  for (const file of ['shell/style.css','shell/settings.css']) {
    await page.addStyleTag({content:readFileSync(join(root,file),'utf8')})
  }
  await page.addStyleTag({content:bundle.output.find(item=>item.fileName.endsWith('.css')).source})
  await page.addScriptTag({content:bundle.output.find(item=>item.isEntry).code})
  await page.evaluate(async()=>{
    const host = document.querySelector('#panel'), modal = document.querySelector('#yy-settings')
    const dispose = (await SkillPlugin.load()).mount(host)
    document.addEventListener('yy:open-settings', async ({detail})=>{
      const target = modal.querySelector('.settings-content')
      target.dataset.section = detail.section
      const unmount = (await SkillPlugin.settings.load()).mount(target)
      modal.addEventListener('close', unmount, {once:true})
      modal.showModal()
    })
    window.dispose = dispose
  })
  const button = name=>page.getByRole('button',{name,exact:true})
  const wait = async (action,match)=>{
    const request = page.waitForRequest(r=>{
      const url = new URL(r.url())
      return url.pathname==='/api/skills/catalog' &&
        Object.entries(match).every(([key,value])=>url.searchParams.get(key)===value)
    })
    await action()
    await request
  }
  await button('Academic Research').waitFor()
  return {page,button,wait,settings,calls,errors,activity,marker,progress}
}

test('Skills 组合筛选和设置交互，测试令牌不落浏览器、只按明确操作清理缓存', {
  timeout: 55000,
}, async t => {
  const {page,button,wait,settings,calls,errors,activity,marker} = await fixture(t)
  await wait(()=>button('下一页').click(),{page:'2'})
  await wait(()=>button('论文写作').click(),{category:'论文写作',page:'1'})
  await wait(()=>button('science').click(),{topic:'science',category:'论文写作'})
  await wait(()=>page.getByRole('searchbox').fill('academic'),{q:'academic',topic:'science'})
  await wait(()=>page.getByRole('combobox',{name:'排序',exact:true}).selectOption('updated'),
    {sort:'updated',category:'论文写作',q:'academic',topic:'science'})
  await button('管理 GitHub 主题').click()
  const dialog = page.locator('#yy-settings')
  const topics = dialog.getByLabel('GitHub 主题',{exact:true})
  await button('创建小技').waitFor()
  const list = dialog.getByRole('group', {name:'小技已启用技能'})
  await list.getByText('未创建原生 Bot').waitFor()
  await list.getByText('search-papers',{exact:true}).waitFor()
  await list.locator('.yy-bs-item').filter({hasText:'broken-copy'}).getByText('副本异常').waitFor()
  assert.equal(await topics.inputValue(),'research, science')
  await page.getByText('Read 未启动',{exact:true}).waitFor()
  await topics.fill('research, bad:query')
  await button('保存设置').click()
  await page.getByText(/最多 24 个主题/).waitFor()
  assert.deepEqual(settings.topics,['research','science'])
  await topics.fill('science, academic，RESEARCH')
  const time = dialog.getByLabel('同步时间',{exact:true})
  assert.ok(await time.isDisabled())
  await page.getByRole('switch',{name:'每天自动同步'}).click()
  await time.fill('18:30')
  await page.getByRole('switch',{name:'提示已下载技能的新版本'}).click()
  await page.getByLabel('默认排序',{exact:true}).selectOption('relevance')
  await wait(()=>button('保存设置').click(),{sort:'relevance'})
  assert.deepEqual(settings.topics,['science','academic','research'])
  assert.equal(settings.syncTime,'18:30')
  assert.equal(settings.autoSync,true)
  assert.equal(settings.checkUpdates,false)
  const token = dialog.getByLabel('GitHub Token',{exact:true})
  assert.equal(await token.getAttribute('type'),'password')
  await token.fill(marker)
  await button('测试连接').click()
  await page.getByText(/连接成功/).waitFor()
  assert.equal(activity.tests,1)
  assert.equal(settings.hasToken,false)
  await button('保存 Token').click()
  await page.getByText('Token 已保存',{exact:true}).waitFor()
  assert.equal(await token.inputValue(),'')
  assert.equal(settings.hasToken,true)
  assert.equal(await page.evaluate(s=>JSON.stringify([localStorage,sessionStorage]).includes(s),marker),false)
  await button('清除 Token').click()
  await page.getByText('已清除本机 Token',{exact:true}).waitFor()
  assert.equal(settings.hasToken,false)
  await page.setViewportSize({width:320,height:640})
  await page.emulateMedia({colorScheme:'dark'})
  const area = dialog.locator('.settings-content')
  assert.ok(await area.evaluate(e=>e.scrollHeight>e.clientHeight && e.scrollWidth<=e.clientWidth))
  await button('清除缓存').click()
  await button('取消').click()
  assert.equal(activity.clears,0)
  await button('清除缓存').click()
  await button('确认清除').click()
  await page.getByText('已清除文档与全文翻译缓存',{exact:true}).waitFor()
  assert.equal(activity.clears,1)
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  await button('academic').waitFor()
  await page.evaluate(()=>window.dispose())
  assert.ok(calls.length>=6)
  assert.deepEqual(errors,[])
})

test('Skills 同步结果在主题行内显示并可关闭，只有存在错误详情时才显示展开入口', {timeout:35000},async t=>{
  const message = '已保留本机最新目录 · 11465 个技能'
  const {page,button,errors,wait} = await fixture(t,{message,shared:true})
  const sources = page.locator('.sk-sources')
  const result = sources.getByText(message,{exact:true})
  const notice = page.locator('.sk-notice')
  await result.waitFor()
  assert.equal(await sources.locator('details,summary').count(),0)
  assert.equal(await notice.textContent(),'')
  const center = async item=>item.evaluate(e=>e.getBoundingClientRect().top+e.getBoundingClientRect().height/2)
  for (const width of [1440,1024,768,390,320]) {
    await page.setViewportSize({width,height:780})
    assert.ok(await sources.evaluate(e=>e.scrollWidth<=e.clientWidth+1), '主题行超出 '+width)
    assert.ok(await result.isVisible() && await button('关闭提示').isVisible())
    if (width>=1024) {
      assert.ok(Math.abs(await center(result)-await center(button('管理 GitHub 主题')))<2)
      assert.ok(Math.abs(await center(result)-await center(button('补充采集')))<2)
    }
  }
  await button('关闭提示').click()
  await wait(()=>button('science').click(),{topic:'science'})
  assert.equal(await result.count(),0)
  await button('补充采集').click()
  await notice.locator('summary').click()
  await notice.getByText('达到额度',{exact:true}).waitFor()
  assert.ok(await button('重试').isVisible() && await button('设置 GitHub Token').isVisible())
  await button('关闭提示').click()
  assert.equal(await notice.textContent(),'')
  await page.evaluate(()=>window.dispose())
  assert.deepEqual(errors,[])
})

test('Skills 公共索引、手动补充采集与匿名限流的 Token 直达入口', {timeout:55000},async t=>{
  const {page,button,settings,errors,activity,marker} = await fixture(t)
  const modal = page.locator('#yy-settings')
  const field = modal.getByLabel('GitHub Token',{exact:true})
  const focused = selector=>page.waitForFunction(label=>document.activeElement?.getAttribute('aria-label')===label,selector)
  const exit = async()=>{await page.keyboard.press('Escape'); await modal.waitFor({state:'hidden'})}
  const hint = button('设置 GitHub Token')
  const notice = page.locator('.sk-notice')
  await button('设置公共索引').click()
  await focused('公共索引仓库')
  await modal.getByText('未配置',{exact:true}).waitFor()
  assert.ok(await button('立即同步').isDisabled())
  const source = modal.getByLabel('公共索引仓库',{exact:true})
  await source.fill('https://external.invalid/demo/catalog')
  await button('保存索引设置').click()
  await page.getByText(/请填写公开的 GitHub 仓库地址/).waitFor()
  assert.equal(settings.catalogRepo,'')
  await source.fill('https://github.com/demo/catalog.git')
  await page.getByRole('switch',{name:'自动更新公共索引'}).click()
  await button('保存索引设置').click()
  await page.getByText(/可点击「立即同步」更新目录/).waitFor()
  assert.equal(settings.catalogRepo,'demo/catalog')
  assert.equal(settings.catalogAuto,false)
  await exit()
  assert.deepEqual(activity.sync,[])
  await button('同步公共索引').click()
  await page.getByText('公共索引 · 42 项').waitFor()
  await page.locator('.sk-sources').getByText('公共索引已更新').waitFor()
  assert.deepEqual(activity.sync,[{shared:true}])
  await button('补充采集').click()
  await notice.getByText(/可重试时间/).waitFor()
  assert.deepEqual(activity.sync.at(-1),{})
  await hint.click()
  await focused('GitHub Token')
  assert.equal(await modal.getByRole('link',{name:'申请 GitHub Token'}).getAttribute('href'),
    'https://github.com/settings/personal-access-tokens/new')
  await exit()
  await button('关闭提示').click()
  await button('README').click()
  await page.getByText(/未获取到 README/).waitFor()
  await hint.click()
  await focused('GitHub Token')
  await exit()
  await page.getByLabel('查看配套文件').selectOption('example.txt')
  await page.locator('.sk-files').getByRole('button',{name:'设置 GitHub Token'}).waitFor()
  await button('科研 Skill 广场').click()
  await button('下载').click()
  const preview = page.getByRole('dialog',{name:'导入技能'})
  await preview.getByText(/可重试时间/).waitFor()
  assert.deepEqual(activity.downloads,[{url:'https://github.com/example/academic',branch:'main',commit:'d'.repeat(40),
    catalogId:'e'.repeat(32)}])
  await hint.click()
  await focused('GitHub Token')
  await field.fill(marker)
  await button('保存 Token').click()
  await page.getByText('Token 已保存',{exact:true}).waitFor()
  await exit()
  await preview.waitFor()
  await hint.waitFor({state:'hidden'})
  await preview.getByLabel('分支或版本').fill('custom')
  await button('读取').click()
  await preview.getByText(/可重试时间/).waitFor()
  assert.deepEqual(activity.downloads.at(-1),{url:'https://github.com/example/academic',branch:'custom'})
  assert.equal(await hint.count(),0)
  await page.keyboard.press('Escape')
  await preview.waitFor({state:'hidden'})
  await page.getByRole('searchbox').fill('academic')
  await button('搜索 GitHub').click()
  await notice.getByText(/可重试时间/).waitFor()
  assert.deepEqual(activity.sync.at(-1),{query:'academic'})
  assert.equal(await hint.count(),0)
  await button('关闭提示').click()
  assert.equal(await notice.textContent(),'')
  assert.equal(await page.evaluate(s=>JSON.stringify([localStorage,sessionStorage]).includes(s),marker),false)
  await page.evaluate(()=>window.dispose())
  assert.deepEqual(errors,[])
})

test('Skills 状态按发布清单刷新，等待本机同步完成并保留未保存输入', {timeout:45000},async t=>{
  const {page,button,settings,activity,progress,errors} = await fixture(t)
  const dialog = page.locator('#yy-settings')
  Object.assign(settings,{catalogRepo:'demo/catalog',catalogCount:1507,catalogPackages:44,catalogPending:107,
    catalogDescribed:88,catalogStatus:'ok',catalogUpdatedAt:'2026-12-20T11:21:15Z',
    catalogCheckedAt:'2026-12-20T11:31:09Z',catalogNextCheck:'2026-12-20T12:32:00Z',
    catalogNextRunAt:'2026-12-20T12:17:00Z'})
  await button('管理 GitHub 主题').click()
  const section = dialog.locator('fieldset').filter({hasText:'公共技能索引'})
  const metrics = section.locator('.sk-index-metrics')
  const metric = label=>metrics.locator('div').filter({hasText:label}).locator('dd')
  await section.getByText('正常',{exact:true}).waitFor()
  assert.equal(await metric('已收录技能包').textContent(),'44')
  assert.equal(await metrics.getByText('1,507',{exact:true}).count(),1)
  assert.equal(await metric('技能简介覆盖率').textContent(),'5.84%')
  assert.equal(await metric('等待检查仓库').textContent(),'107')
  assert.match(await metric('最近更新时间').textContent(),/\d+:21/)
  assert.match(await metric('下次计划采集').textContent(),/\d+:17/)
  assert.match(await section.locator('.sk-index-status .sk-conf-note').textContent(),/下次本机检查.+\d+:32/)
  assert.deepEqual(activity.sync,[])
  await section.scrollIntoViewIfNeeded()
  for (const width of [1440,1024,768,320]) {
    await page.setViewportSize({width,height:780})
    for (const colorScheme of ['light','dark']) {
      await page.emulateMedia({colorScheme})
      assert.ok(await section.evaluate(e=>e.scrollWidth<=e.clientWidth+1))
      assert.ok(await metrics.evaluate(e=>[...e.children].every(row=>row.scrollWidth<=row.clientWidth+1)))
      if (process.env.YY_STATUS_SHOTS && (width===320||width===1440)) {
        await section.screenshot({path:'.cache/skills-hourly-'+width+'-'+colorScheme+'.png'})
      }
    }
  }
  const repo = dialog.getByLabel('公共索引仓库',{exact:true})
  const topics = dialog.getByLabel('GitHub 主题',{exact:true})
  await topics.fill('unsaved')
  await repo.fill('another/catalog')
  await dialog.getByRole('switch',{name:'自动更新公共索引'}).click()
  activity.holdSync = true
  await button('立即同步').focus()
  await page.keyboard.press('Enter')
  await section.getByText('正在同步',{exact:true}).waitFor()
  assert.ok(await button('立即同步').isDisabled())
  assert.deepEqual(activity.sync,[{shared:true}])
  Object.assign(settings,{catalogCount:11465,catalogPackages:238,catalogPending:0,catalogDescribed:371,
    catalogStatus:'partial',catalogUpdatedAt:'2026-12-20T12:48:58Z'})
  Object.assign(progress,{running:false,lastSync:settings.catalogUpdatedAt,message:'公共索引已更新'})
  await section.getByText('部分完成',{exact:true}).waitFor()
  assert.equal(await metric('已收录技能包').textContent(),'238')
  assert.equal(await metric('等待检查仓库').textContent(),'0')
  assert.equal(await metric('技能简介覆盖率').textContent(),'3.24%')
  assert.ok(await button('立即同步').isEnabled())
  assert.equal(await repo.inputValue(),'another/catalog')
  assert.equal(await topics.inputValue(),'unsaved')
  assert.equal(await dialog.getByRole('switch',{name:'自动更新公共索引'}).getAttribute('aria-checked'),'false')
  assert.equal(settings.catalogRepo,'demo/catalog')
  assert.equal(settings.catalogAuto,true)
  activity.failSync = true
  await button('立即同步').click()
  await section.getByText(/GitHub 已限流.*Token/).waitFor()
  assert.equal(await metric('已收录技能包').textContent(),'238')
  assert.ok(await button('立即同步').isEnabled())
  assert.equal(await repo.inputValue(),'another/catalog')
  activity.failSync = false
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  await page.setViewportSize({width:1440,height:780})
  await page.getByText('公共索引 · 11,465 项').waitFor()
  for (const [kind,text] of [['stale','更新延迟'],['error','同步失败'],['unknown','状态未知']]) {
    Object.assign(settings,{catalogStatus:kind,catalogPending:null,catalogDescribed:null,catalogNextRunAt:null})
    await button('管理 GitHub 主题').click()
    await section.getByText(text,{exact:true}).waitFor()
    assert.equal(await metric('等待检查仓库').textContent(),'—')
    assert.equal(await metric('技能简介覆盖率').textContent(),'—')
    assert.equal(await metric('下次计划采集').textContent(),'—')
    await page.keyboard.press('Escape')
    await dialog.waitFor({state:'hidden'})
  }
  assert.deepEqual(errors,[])
})
