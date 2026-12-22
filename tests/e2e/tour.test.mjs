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
    'yy.tours.v1':{agent:{state:'done',seen:['start','pair','environment','project','model','review']}},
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
  assert.equal((await state()).agent.seen.length,7)
  await settings()
  const row=page.locator('.yt-row').filter({hasText:'Agent'})
  await row.getByText('重新体验').click()
  await step('start')
  await click('下一步')
  await step('pair')
  assert.match(await guide.innerText(),/本机服务就绪后/)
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
  await guide.getByText('从文献库导入论文').waitFor()
  assert.equal(await guide.count(),1)
  assert.equal((await state()).agent.state,'paused')
  await click('跳过引导')
  await page.locator('nav [data-plugin="agent"]').click()
  await page.getByRole('button',{name:'下载 Orca',exact:true}).waitFor()
  assert.equal((await state()).read.state,'skipped')
  assert.equal(await guide.count(),0)
  assert.deepEqual(errors,[])
})

test('Agent 基础练习逐步指向实际操作位置，模型与差异只在本地预演', {timeout:50000},async t=>{
  const {page,guide,step,errors,click,shot,checks}=await workspace(t,{'yy.tours.v1':{global:{state:'done'}}})
  const steps = {start:'start',pair:'connect',environment:'check',project:'project',model:'model',review:'diff',bot:'bot'}
  const live = page.locator('.orca-panel:not(.ag-practice .orca-panel)').first()
  for (const [key,id] of Object.entries(steps)) {
    await step(key)
    const target=page.locator('[data-guide="agent-guide-'+id+'"]')
    await target.waitFor()
    const box=await target.boundingBox()
    const ring=await page.locator('.yy-tour-ring').boundingBox()
    assert.ok(ring && Math.abs(ring.x - box.x)<=6 && Math.abs(ring.width-box.width)<=11,key)
    assert.ok(await live.evaluate(el=>el.inert))
    await shot('agent-'+id)
    if(key==='model'){
      await target.click()
      await page.locator('.ag-model').waitFor()
      await click('下一步')
    } else if(key==='review'){
      await target.click()
      assert.equal(await page.locator('.ag-content details').getAttribute('open'),null)
      await click('下一步')
    } else await target.click()
  }
  await guide.waitFor({state:'hidden'})
  assert.equal(await page.locator('.yy-tour-practice').count(),0)
  assert.ok(await live.evaluate(el=>!el.inert))
  assert.deepEqual(checks,[])
  assert.deepEqual(errors,[])
})

test('小窗浏览时固定关闭和导航按钮，仅引导正文可滚动', {timeout:40000},async t=>{
  const {page,guide,step,errors}=await workspace(t,{},true)
  await step('welcome')
  await page.setViewportSize({width:320,height:255})
  const main=guide.locator('.yt-main')
  await page.waitForFunction(()=>{
    const el=document.querySelector('.yy-tour-card .yt-main')
    return el && el.clientHeight>0 && el.scrollHeight>el.clientHeight
  })
  const before=await guide.locator('footer').boundingBox()
  assert.ok(before.y+before.height<=255)
  await main.evaluate(el=>el.scrollTop=el.scrollHeight)
  assert.ok(await main.evaluate(el=>el.scrollTop>0))
  assert.deepEqual(await guide.locator('footer').boundingBox(),before)
  await guide.getByRole('button',{name:'开始体验'}).click()
  await step('navigation')
  await guide.getByRole('button',{name:'关闭引导'}).click()
  await guide.waitFor({state:'hidden'})
  assert.deepEqual(errors,[])
})

test('进阶指南在刷新和暂停后都能继续，未打开论文时高亮打开论文的加号', {timeout:45000}, async t=>{
  const {page,guide,click,step,settings,state,errors}=await workspace(t,{
    'yy.tours.v1':{'@auto':{state:'skipped'},'read/providers':{state:'active',step:'translator'}},
  })
  async function resume() {
    await settings()
    const group=page.locator('.yt-entry').filter({has:page.getByText('Read',{exact:true})})
    await group.locator('summary').click()
    await group.getByRole('button',{name:/翻译服务与小译.*继续/}).click()
  }
  await resume()
  await step('translator')
  await page.locator('[data-guide="read-upload"]').waitFor()
  await guide.getByText(/点「＋」打开一篇论文/).waitFor()
  await page.waitForFunction(()=>{
    const add = document.querySelector('[data-guide="read-open"]')?.getBoundingClientRect()
    const rect = document.querySelector('.yy-tour-ring:not([hidden])')?.getBoundingClientRect()
    return add && rect && Math.abs(rect.x-add.x)<=6 && Math.abs(rect.y-add.y)<=6 &&
      Math.abs(rect.width-add.width)<=11 && Math.abs(rect.height-add.height)<=11
  })
  await click('下一步')
  await step('feedback')
  await page.reload()
  await resume()
  await step('feedback')
  await click('上一步')
  await step('translator')
  await click('关闭引导')
  assert.equal((await state())['read/providers'].state,'paused')
  await resume()
  await step('translator')
  await click('下一步')
  await click('完成引导')
  assert.equal((await state())['read/providers'].state,'done')
  assert.deepEqual(errors,[])
})

test('仅看科研流程的新增步骤时，示例与实际步骤保持一致', {timeout:40000}, async t=>{
  const seen = ['paper','translate','explain','note','wiki','find','enable','compose','journal']
  const {guide,page,step,settings,state,click,errors}=await workspace(t,{
    'yy.tours.v1':{'@auto':{state:'skipped'},workflow:{state:'done',seen}},
  })
  await settings()
  await page.locator('.yt-row').filter({hasText:'体验完整科研流程'}).getByText('仅看新增').click()
  await step('compile')
  assert.equal(await guide.locator('.yt-caption strong').textContent(),'Write')
  assert.match(await guide.locator('.yt-preview').textContent(),/PDF 编译通过/)
  await click('完成引导')
  assert.ok((await state()).workflow.seen.includes('compile'))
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
  await page.locator('.yt-row').filter({hasText:'Agent'}).getByText('重新体验').click()
  await step('start')
  assert.match(await guide.innerText(),/Orca 服务已就绪/)
  await click('下一步')
  await step('pair')
  assert.match(await guide.innerText(),/已连接就直接继续/)
  await page.keyboard.press('Escape')
  await settings()
  await page.getByRole('switch',{name:/自动引导/}).uncheck()
  await page.getByRole('button',{name:'关闭设置'}).click()
  await page.locator('nav [data-plugin="read"]').click()
  await page.locator('[data-guide="read-tabs"]').waitFor()
  assert.equal((await state())['@auto'].state,'skipped')
  assert.equal(await guide.count(),0)
  assert.deepEqual(errors,[])
})


test('五个工作区的每项进阶指南均可单独打开并走完，不触发配对、写入或示例操作', {timeout:100000}, async t=>{
  const {page, guide, click, state, settings, errors} = await workspace(t, {
    'yy.tours.v1':{'@auto':{state:'skipped'}},
  })
  // Leave the workspaces empty to exercise guides opened directly from settings.
  await page.route('http://127.0.0.1:6772/', route=>route.request().method()==='GET'
    ? route.fulfill({contentType:'text/html',body:'<p>NoteDiscovery</p>'}) : route.fallback())
  await page.route('**/api/**', route=>{
    const request = route.request(), url = new URL(request.url())
    if (request.method()!=='GET' || url.origin!==new URL(page.url()).origin) return route.fallback()
    const mocks = {
      '/api/write/compilers':{engines:[]},
      '/api/yy/services/note':{state:'running',address:'127.0.0.1:6772'},
      '/api/yy/services/skills':{state:'running',address:'127.0.0.1:6773'},
      '/api/note/agent':{messages:[],busy:false},
      '/api/note/agent/catalog':{state:'missing',models:[]},
      '/api/note/agent/mcp':{state:'disconnected'},
      '/api/note/agent/automation':{initialized:true,bot:'missing',paper:{state:'idle'},diary:{enabled:false}},
      '/api/skills/settings':{sort:'research',topics:[],catalogCount:0},
      '/api/skills/library':{items:[]},
      '/api/skills/sync':{running:false,errors:[]},
      '/api/skills/catalog':{items:[],total:0,page:1,size:12},
    }
    return mocks[url.pathname] ? route.fulfill({json:mocks[url.pathname]}) : route.fallback()
  })
  await settings()
  const entries = page.locator('.yt-entry:has(details)')
  assert.deepEqual(await entries.locator('.yt-row strong').allTextContents(),['Agent','Read','Write','Note','Skills'])
  const count = await entries.locator('details button').count()
  assert.ok(count >= 5)
  for (let i=0; i<count; i++) {
    if (i) await settings()
    const topic = entries.locator('details button').nth(i)
    await topic.locator('..').locator('summary').click()
    const title = await topic.innerText()
    await topic.click()
    await guide.waitFor()
    await page.locator('.plugin-panel:not([hidden]) > .plugin-loading').waitFor({state:'hidden'})
    const n = Number((await guide.locator('.yt-top span').innerText()).split('/')[1])
    assert.ok(n>0,title)
    for (let j=1; j<=n; j++) {
      assert.equal(await guide.locator('.yt-top span').innerText(), j+' / '+n,title)
      await page.locator('.yy-tour-ring').waitFor({state:'visible',timeout:4000}).catch(()=>{
        assert.fail(title+' 第 '+j+' 步没有定位到操作入口')
      })
      if (/使用小记整理 Wiki|论文订阅与每日总结/.test(title)) {
        // This workspace has no Bot. The target must be the setup action,
        // not the header or an inactive input.
        const aligned = id => page.waitForFunction(key=>{
          const button = document.querySelector('[data-guide="'+key+'"]')?.getBoundingClientRect()
          const ring = document.querySelector('.yy-tour-ring:not([hidden])')?.getBoundingClientRect()
          return button?.width && ring && ['left','top','right','bottom'].every(edge=>Math.abs(button[edge]-ring[edge])<=6)
        },id,{timeout:4000})
        await aligned('note-create')
        if (j===1) {
          await page.locator('[data-guide="note-collapse"]').click()
          await aligned('note-expand')
          await page.locator('[data-guide="note-expand"]').click()
          await aligned('note-create')
        }
      }
      const next = j<n ? '下一步' : '完成引导'
      const control = guide.getByRole('button',{name:next,exact:true})
      assert.ok(await control.evaluate(el=>{
        const box=el.getBoundingClientRect()
        return box.top>=0 && box.bottom<=innerHeight && box.left>=0 && box.right<=innerWidth
      }),title)
      await click(next)
    }
    await guide.waitFor({state:'hidden'})
  }
  const finished=Object.entries(await state()).filter(([id,item])=>id.includes('/') && item.state==='done')
  assert.equal(finished.length,count)
  t.diagnostic('已检查 '+count+' 项进阶指南')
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
