import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer, preview } from 'vite'

async function workspace(t, preferences = {}, small = false, online = false) {
  const temp = await mkdtemp(join(tmpdir(),'yy-tour-'))
  let server, browser
  t.after(async () => {
    await browser?.close()
    await server?.close()
    await rm(temp,{recursive:true,force:true,maxRetries:10,retryDelay:200})
  })
  const listen = {host:'127.0.0.1', port:0, strictPort:false, hmr:false}
  if (process.env.YY_TEST_PREVIEW) server = await preview({preview:listen})
  else {
    server = await createServer({server:listen, cacheDir:join(temp,'vite'), logLevel:'error'})
    await server.listen()
  }
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  browser = await chromium.launch({executablePath:process.env.YY_TEST_CHROMIUM || undefined})
  const page = await browser.newPage({
    serviceWorkers:'block', colorScheme:small?'dark':'light',
    viewport:small?{width:320,height:568}:{width:1320,height:820},
  })
  page.setDefaultTimeout(6500)
  const errors = [], checks = []
  page.on('pageerror', error=>errors.push(error.message))
  await page.addInitScript(data=>{
    if (window !== top || sessionStorage.getItem('seeded')) return
    sessionStorage.setItem('seeded','yes')
    for (const [key,value] of Object.entries(data)) localStorage.setItem(key,typeof value==='string'?value:JSON.stringify(value))
  },preferences)
  await page.route('**/*',route=>{
    const req = route.request(), url = new URL(req.url())
    if (online && req.method()==='GET' && req.url()==='http://127.0.0.1:6768/web-index.html') {
      return route.fulfill({contentType:'text/html',body:'<textarea>Draft</textarea>'})
    }
    // Opening Agent settings invokes the existing local, read-only harness check.
    if (req.method()==='POST' && req.url()===origin+'/api/orca/diagnostics') {
      checks.push(req.postData())
      return route.fulfill({ json:{desktop:{installed:false},profile:'local-default',agents:[]} })
    }
    if (req.method() !== 'GET' || url.origin !== origin) {
      errors.push(req.method()+' '+url.pathname)
      return route.abort()
    }
    if (!url.pathname.startsWith('/api/')) return route.continue()
    if (url.pathname==='/api/orca/status') return route.fulfill({json:{
      supported:true,installed:online,running:online,available:online,downloaded:false,operation:null,
    }})
    return route.fulfill({json:[]})
  })
  await page.goto(origin)
  const guide = page.getByRole('dialog',{name:'入门引导'})
  const click = name => guide.getByRole('button',{name,exact:true}).click()
  const step = async id => {
    await page.locator('.yy-tour-card[data-step="'+id+'"]').waitFor()
    assert.ok(await guide.evaluate(el=>{
      const r=el.getBoundingClientRect()
      return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight && el.scrollWidth<=el.clientWidth+1
    }),id)
  }
  const state = () => page.evaluate(()=>JSON.parse(localStorage.getItem('yy.tours.v1')))
  const settings = async () => {
    await page.locator('[data-guide="shell-settings"]').click()
    await page.getByLabel('选择设置页面').selectOption({label:'入门指南'})
    await page.locator('.yt-menu').waitFor()
  }
  const shot = async name=>{
    if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/tour-'+name+'.png'})
  }
  return {guide,click,page,errors,checks,step,state,settings,shot}
}

test('首次使用，真实控件、嵌套弹窗和完整科研流程不触发真实业务操作', {timeout:65000}, async t=>{
  const {page,guide,click,step,shot,state,errors,checks} = await workspace(t)
  await step('welcome')
  assert.deepEqual(await guide.locator('.yt-choices strong').allTextContents(),['Agent','Read','Write','Note','Skills'])
  await shot('welcome')
  await guide.getByRole('button',{name:/开始体验/}).click()
  await step('navigation')
  await shot('nav')
  await click('下一步')
  await step('orca')
  await page.getByRole('button',{name:'下载 Orca',exact:true}).waitFor()
  await shot('orca')
  await click('暂时跳过')
  await step('plugins')
  await page.getByRole('button',{name:'插件管理'}).click()
  await guide.waitFor({state:'hidden'})
  await page.getByRole('button',{name:'关闭插件管理'}).click()
  await step('settings')
  assert.deepEqual(checks,[])
  await page.locator('[data-guide="shell-settings"]').click()
  await guide.waitFor({state:'hidden'})
  await page.getByRole('button',{name:'关闭设置'}).click()
  await step('choose')
  const beforeStory = checks.length
  assert.ok(checks.every(data=>data===null))
  await guide.getByRole('button',{name:/体验完整科研流程/}).click()
  await step('paper')
  await shot('story')
  for (const id of ['translate','explain','note','wiki','find','enable','compose','compile','journal']) {
    await guide.locator('button.yt-primary').click()
    await step(id)
  }
  await click('完成引导')
  await guide.waitFor({state:'hidden'})
  assert.equal((await state()).global.state,'done')
  assert.equal((await state()).workflow.state,'done')
  assert.equal(checks.length,beforeStory)
  assert.deepEqual(errors,[])
})

test('跳过、设置重看、暂停恢复、升级增量、重置与禁用工作区', {timeout:60000}, async t=>{
  const {page,guide,click,step,settings,state,errors,shot}=await workspace(t,{
    'yy.plugins.disabled.v1':['write'],
    'yy.tours.v1':{agent:{state:'done',seen:['start','pair','environment','project','review']}},
  })
  await step('welcome')
  assert.equal(await guide.getByText('Write',{exact:true}).count(),0)
  await click('跳过全部引导')
  await page.reload()
  await page.getByRole('button',{name:'下载 Orca',exact:true}).waitFor()
  assert.equal((await state())['@auto'].state,'skipped')
  assert.equal(await guide.count(),0)
  await settings()
  assert.equal(await page.locator('.yt-menu').getByText('Write',{exact:true}).count(),0)
  await shot('settings')
  await page.getByText('仅看新增',{exact:true}).click()
  await step('bot')
  await click('完成引导')
  assert.equal((await state()).agent.seen.length,6)
  await settings()
  const row=page.locator('.yt-row').filter({hasText:'Agent'})
  await row.getByText('重新体验').click()
  await step('start')
  await click('暂时跳过')
  await step('pair')
  await page.keyboard.press('Escape')
  assert.equal((await state()).agent.state,'paused')
  await page.reload()
  await settings()
  await row.getByText('继续').click()
  await step('pair')
  await click('上一步')
  await step('start')
  await click('关闭引导')
  await settings()
  await page.getByText('重置全部进度',{exact:true}).click()
  await page.getByText('确认重置',{exact:true}).click()
  await page.getByRole('button',{name:'关闭设置'}).click()
  await step('welcome')
  assert.equal((await state()).agent,undefined)
  assert.deepEqual(errors,[])
})

test('小尺寸深色界面可以从欢迎页直达 Agent，在切换插件后清除旧浮层', {timeout:40000},async t=>{
  const {page,guide,click,step,errors,state,shot}=await workspace(t,{},true)
  await step('welcome')
  await shot('mobile')
  await guide.getByRole('button',{name:/Agent/}).click()
  await step('start')
  await shot('mobile-start')
  await page.setViewportSize({width:1000,height:640})
  await page.locator('nav [data-plugin="read"]').click()
  await guide.getByText('从一篇论文开始').waitFor()
  assert.equal(await guide.count(),1)
  assert.equal((await state()).agent.state,'paused')
  await click('跳过引导')
  await page.locator('nav [data-plugin="agent"]').click()
  await page.getByRole('button',{name:'下载 Orca',exact:true}).waitFor()
  assert.equal((await state()).read.state,'skipped')
  assert.equal(await guide.count(),0)
  assert.deepEqual(errors,[])
})

test('已运行的 Orca 跳过启动和已隐藏的配对提示，刷新保持位置且不发起配对', {timeout:45000},async t=>{
  const {page,guide,step,click,state,settings,errors} = await workspace(t,{
    'yy.tours.v1': {global:{state:'done'}}, 'yy.agent.hidePairHint.v1':'1',
  },false,true)
  await step('environment')
  await click('下一步')
  await step('project')
  await page.reload()
  await step('project')
  await page.keyboard.press('Escape')
  assert.equal((await state()).agent.step,'project')
  await settings()
  await page.getByRole('switch',{name:/自动引导/}).uncheck()
  await page.getByRole('button',{name:'关闭设置'}).click()
  await page.locator('nav [data-plugin="read"]').click()
  await page.locator('[data-guide="read-tabs"]').waitFor()
  assert.equal((await state())['@auto'].state,'skipped')
  assert.equal(await guide.count(),0)
  assert.deepEqual(errors,[])
})

test('进度损坏时仍可入门，阻止写入浏览器存储时可完成当前页引导', {timeout:40000},async t=>{
  const {page,step,click,guide,errors}=await workspace(t,{'yy.tours.v1':'{broken'})
  await step('welcome')
  await page.evaluate(()=>{
    const original = Storage.prototype.setItem
    Storage.prototype.setItem = function(key,value) {
      if (key==='yy.tours.v1') throw new DOMException('test','QuotaExceededError')
      return original.call(this,key,value)
    }
  })
  await guide.getByRole('button',{name:/开始体验/}).click()
  await step('navigation')
  await click('跳过引导')
  await guide.waitFor({state:'hidden'})
  await page.locator('nav [data-plugin="read"]').click()
  await step('import')
  await click('跳过引导')
  await page.locator('nav [data-plugin="agent"]').click()
  await step('start')
  assert.deepEqual(errors,[])
})
