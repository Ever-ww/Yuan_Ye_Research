import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build } from 'vite'

test('Note 与 Skills 引导独立，自动化和技能预览仅在用户打开后讲解，不代替用户提交', {
  timeout: 75000,
}, async t => {
  const { output } = await build({
    root: fileURLToPath(new URL('../../frontend/', import.meta.url)),
    configFile:false, publicDir:false, logLevel:'error', build:{ write:false, minify:false },
  })
  const files = new Map(output.map(file => ['/'+file.fileName,file]))
  const mime = { html:'text/html', js:'text/javascript', css:'text/css', png:'image/png', svg:'image/svg+xml' }
  const origin = 'http://127.0.0.1:5173'
  const browser = await chromium.launch({executablePath:process.env.YY_TEST_CHROMIUM || undefined})
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:1440,height:872}, serviceWorkers:'block'})
  page.setDefaultTimeout(7500)
  const unexpected = [], queries = []
  const skill = {id:'a'.repeat(32), name:'示例绘图', repo:'demo/plots', path:'SKILL.md', commit:'c'.repeat(40),
    category:'科研绘图', description:'绘制实验图', topics:[], branch:'main', stars:2}
  const automation = {initialized:true, bot:'ready', papers:false, paper:{state:'idle',completed:0,revision:0},
    diary:{state:'ready',enabled:false,time:'22:30'}}
  let opened = 0
  page.on('pageerror',e=>unexpected.push(e.message))
  await page.addInitScript(()=>{
    if (window!==top || localStorage.getItem('yy.tours.v1')) return
    localStorage.setItem('yy.tours.v1',JSON.stringify({global:{state:'done'}}))
    localStorage.setItem('yy.plugins.disabled.v1',JSON.stringify(['agent','read','write']))
    localStorage.setItem('yy.note.assistant.layout.v1',JSON.stringify({collapsed:false}))
  })
  // No real server, vault, Orca bridge or GitHub. In particular no POST is
  // expected while walking through either tour or inspecting automation.
  await page.route('**/*',route=>{
    const request = route.request(), url = new URL(request.url())
    const json = data => route.fulfill({json:data})
    if (request.method()==='GET' && url.href==='http://127.0.0.1:6772/') {
      return route.fulfill({contentType:'text/html',body:'<p>NoteDiscovery</p>'})
    }
    if (request.method()==='GET' && url.origin===origin) {
      const item = files.get(url.pathname)
      if (item) return route.fulfill({contentType:mime[item.fileName.split('.').at(-1)] || 'application/octet-stream',
        body:item.type==='chunk'?item.code:Buffer.from(item.source)})
      switch (url.pathname) {
        case '/api/yy/services/read':
        case '/api/yy/services/write': return json({state:'stopped'})
        case '/api/yy/services/note': return json({state:'running',address:'127.0.0.1:6772'})
        case '/api/yy/services/skills': return json({state:'running',address:'127.0.0.1:6773'})
        case '/api/orca/status': return json({available:false})
        case '/api/note/agent': return json({messages:[],busy:false})
        case '/api/note/agent/catalog': return json({state:'ready',agent:'codex',models:[],hint:''})
        case '/api/note/agent/mcp': return json({state:'connected'})
        case '/api/note/agent/automation': return json(automation)
        case '/api/note/agent/automation/activity': return json(automation.paper)
        case '/api/skills/agent': return json({session:'demo',messages:[],sessions:[],busy:false})
        case '/api/skills/agent/catalog': return json({state:'missing',models:[],hint:'尚未创建'})
        case '/api/skills/library/bot-bindings': return json({items:[]})
        case '/api/skills/library/bot-skills': return json({note:{state:'ready',skills:[],agentOnly:[],conflicts:[],unknown:[]}})
        case '/api/skills/settings': return json({sort:'research',topics:['research'],catalogRepo:'demo/catalog',catalogCount:1})
        case '/api/skills/library': return json({items:[{name:'本地示例',origin:'本地上传',path:'SKILL.md',
          version:'b'.repeat(64),files:['SKILL.md'],text:'# 示例',bindings:[],warnings:[],consumers:[]}],directory:'demo'})
        case '/api/skills/sync': return json({running:false,errors:[]})
        case '/api/skills/catalog':
          queries.push(url.searchParams.get('q'))
          return json({items:[skill],total:1,page:1,size:12})
        case '/api/skills/catalog/'+skill.id:
          opened++
          return json({...skill,readme:'# Demo',readmePath:'README.md',files:['SKILL.md']})
      }
    }
    unexpected.push(request.method()+' '+url.pathname)
    return route.abort()
  })
  const guide = page.getByRole('dialog',{name:'入门引导',exact:true})
  const step = title=>guide.getByText(title,{exact:true}).waitFor()
  const next = ()=>guide.getByRole('button',{name:'下一步',exact:true}).click()
  const pointsTo = id=>page.waitForFunction(id=>{
    const control = document.querySelector('[data-guide="'+id+'"]')
    const ring = document.querySelector('.yy-tour-ring:not([hidden])')
    if (!control || !ring) return false
    const box = control.getBoundingClientRect(), rect = ring.getBoundingClientRect()
    return box.width > 0 && Math.abs(box.x - rect.x) <= 6 && Math.abs(box.y - rect.y) <= 6 &&
      Math.abs(box.width - rect.width) <= 11 && Math.abs(box.height - rect.height) <= 11
  },id)
  async function replay(name) {
    await page.locator('[data-guide="shell-settings"]').click()
    await page.getByLabel('选择设置页面').selectOption({label:'入门指南'})
    await page.locator('.yt-row').filter({hasText:name}).getByText('重新体验').click()
  }
  async function checkCard(width, colorScheme) {
    await page.setViewportSize({width,height:680})
    await page.emulateMedia({colorScheme})
    await page.waitForFunction(()=>{
      const card = document.querySelector('[role="dialog"][aria-label="入门引导"]')
      if (!card) return false
      const rect = card.getBoundingClientRect()
      return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight &&
        card.scrollWidth<=card.clientWidth + 1 && parseFloat(getComputedStyle(card).paddingInlineStart)>=10
    })
  }
  async function finish() {
    await guide.getByRole('button',{name:'完成引导',exact:true}).click()
    await guide.waitFor({state:'hidden'})
  }
  await page.goto(origin+'/index.html?plugin=note')
  await step('找到本机笔记库')
  await page.locator('[data-guide="note-automation"]').waitFor()
  assert.equal(await page.locator('.yy-note-frame').count(),1)
  await checkCard(420,'dark')
  await guide.getByText(/收起小记/).waitFor()
  await pointsTo('note-collapse')
  await checkCard(1440,'light')
  await pointsTo('note-notebook')
  await guide.getByText(/AGENTS.md/).waitFor()
  for (const title of ['资料放在哪个目录？','写下第一条个人笔记','把想法连到已有笔记','自己决定自动整理的范围']) {
    await next()
    await step(title)
  }
  await finish()
  await page.locator('[data-guide="note-automation"]').click()
  await step('选择是否订阅 Read')
  await next()
  await step('开启每日总结前先确认范围')
  await guide.getByText(/全部聊天/).waitFor()
  await checkCard(320,'dark')
  await next()
  await step('安排每日总结时间')
  await checkCard(1440,'light')
  await finish()
  for (const name of ['Read 新论文摘要','Orca 每日总结']) {
    assert.equal(await page.getByRole('switch',{name}).getAttribute('aria-checked'),'false')
  }
  await page.getByRole('button',{name:'取消',exact:true}).click()
  await replay('Note')
  await checkCard(420,'light')
  await pointsTo('note-collapse')
  await page.getByRole('button',{name:'收起小记',exact:true}).click()
  await step('找到本机笔记库')
  await pointsTo('note-notebook')
  await guide.getByRole('button',{name:'关闭引导'}).click()
  await page.setViewportSize({width:1440,height:872})
  await page.getByRole('navigation').getByRole('button',{name:'Skills',exact:true}).click()
  await step('先认识科研技能')
  await page.locator('[data-guide="skills-assistant"]').click()
  await page.locator('[data-guide="skills-collapse"]').waitFor()
  await checkCard(420,'light')
  await pointsTo('skills-collapse')
  await guide.getByText(/收起小技/).waitFor()
  await checkCard(1440,'dark')
  await pointsTo('skills-index')
  await checkCard(420,'light')
  await pointsTo('skills-collapse')
  await page.getByRole('button',{name:'收起小技',exact:true}).click()
  await pointsTo('skills-index')
  await checkCard(1440,'light')
  await next()
  await step('试着搜索「科研绘图」')
  const search = page.locator('[data-guide="skills-search"]')
  await search.fill('科研绘图')
  await search.press('Enter')
  await step('本机没找到时再查 GitHub')
  for (const title of ['下载前先读说明','让小技按任务找技能','下载一次，按需启用']) {
    await next()
    await step(title)
  }
  await finish()
  assert.ok(queries.includes('科研绘图'))
  assert.equal(opened,0)
  await page.getByRole('button',{name:'README',exact:true}).click()
  await step('选段翻译或阅读全文')
  await checkCard(375,'light')
  await next()
  await step('在技能包里找子技能')
  await checkCard(1280,'dark')
  await next()
  await step('选择需要的范围')
  await finish()
  assert.equal(opened,1)
  await page.getByRole('button',{name:'科研 Skill 广场',exact:true}).click()
  await page.getByRole('button',{name:'已下载',exact:true}).click()
  await step('为不同 Bot 单独启用')
  await next()
  await step('给小编选择论文项目')
  await next()
  await step('在原生 Orca 中使用')
  await finish()
  const bindings = page.locator('[data-guide="skills-bots"]')
  assert.equal(await bindings.getByRole('checkbox').count(),4)
  assert.equal(await bindings.locator(':checked').count(),0)
  // The installed tab has its own search box. It must not be used for a
  // catalog search, even when replaying from a previously opened workspace.
  await replay('Skills')
  await step('先认识科研技能')
  await next()
  await pointsTo('skills-discover')
  await guide.getByText(/切换到「发现」/).waitFor()
  await page.getByRole('button',{name:'发现',exact:true}).click()
  await pointsTo('skills-search')
  await search.fill('科研绘图')
  await search.press('Enter')
  await step('本机没找到时再查 GitHub')
  await pointsTo('skills-supplement')
  await next()
  await pointsTo('skills-package')
  await next()
  await pointsTo('skills-assistant')
  await page.locator('[data-guide="skills-assistant"]').click()
  await pointsTo('skills-create')
  await checkCard(420,'light')
  await pointsTo('skills-create')
  await next()
  await pointsTo('skills-collapse')
  await page.getByRole('button',{name:'收起小技',exact:true}).click()
  await pointsTo('skills-downloaded')
  await checkCard(1280,'light')
  await step('下载一次，按需启用')
  await page.getByRole('button',{name:'README',exact:true}).click()
  await pointsTo('skills-back')
  await page.getByRole('button',{name:'科研 Skill 广场',exact:true}).click()
  // The return click must not satisfy the underlying library step's advance.
  await pointsTo('skills-downloaded')
  await step('下载一次，按需启用')
  await finish()
  assert.equal(opened,2)
  assert.deepEqual(unexpected,[])
})
