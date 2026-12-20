import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { chatFixture } from './chat-fixture.mjs'

test('小技面板展示真实任务进度、审批、命令、队列、普通模式与搜索联动', {timeout:50000},async t => {
  const root = resolve(import.meta.dirname,'../../frontend/src')
  const [bundle] = await build({configFile:false, logLevel:'silent',
    build:{write:false, lib:{entry:resolve(root,'plugins/skills/chat.ts'),name:'SkillsChat',formats:['iife']}}})
  const web = {
    '/':['text/html; charset=utf-8','<!doctype html><link rel="stylesheet" href="/ui.css">' +
      '<body class="yy-shell"><main class="workspace"><aside style="width:520px;height:100vh"></aside></main>' +
      '<script src="/ui.js"></script><script>window.queries=[];SkillsChat.mountChat(document.querySelector("aside"),' +
      '(...args)=>queries.push(args))</script>'],
    '/ui.js':['text/javascript; charset=utf-8',bundle.output.find(c=>c.isEntry).code],
    '/ui.css':['text/css; charset=utf-8',readFileSync(resolve(root,'shell/style.css'),'utf8') +
      bundle.output.find(c=>c.fileName.endsWith('.css')).source],
    '/api/skills/catalog':['application/json',JSON.stringify({items:[{name:'Demo',repo:'demo/plot',description:'plotting'}]})],
  }
  const f = await chatFixture(t,{web,hold:true,approve:true,empty:true})
  const browser = await chromium.launch({executablePath:process.env.YY_TEST_CHROMIUM || undefined})
  t.after(() => browser.close())
  const page = await browser.newPage({viewport:{width:1140,height:800}})
  const errors = []
  page.on('pageerror', e=>errors.push(e.message))
  page.setDefaultTimeout(5000)
  const btn = name => page.getByRole('button',{name,exact:true})
  await page.goto(f.origin)
  const input = page.getByRole('textbox',{name:'给小技发消息'})
  await btn('创建小技').click()
  const dialog = page.getByRole('dialog',{name:'创建小技'})
  assert.equal(await dialog.getByLabel('Bot 名称').inputValue(),'小技')
  assert.match(await dialog.getByLabel('Bot 身份').inputValue(),/不可信/)
  await btn('创建').click()
  assert.equal(f.created.length,0)
  await btn('连接并创建').click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(f.created.length,1)
  await btn('搜索 GitHub').click()
  for (const width of [306,415,520]) {
    await page.locator('aside').evaluate((n,w)=>n.style.width=w+'px',width)
    for (const target of ['.yn-head','.yn-bar','.yn-picks'])
      assert.ok(await page.locator(target).evaluate(n=>n.scrollWidth <= n.clientWidth + 1),target + ' overflows ' + width)
  }
  assert.equal(await input.inputValue(),'/github ')
  await page.locator('input[accept*=".md"]').setInputFiles({
    name:'notes.md',mimeType:'text/markdown',buffer:Buffer.from('sample-text-attachment')})
  await page.locator('.ys-attachment').waitFor()
  await input.fill('/github 图表')
  await input.press('Enter')
  await page.getByText('正在匹配',{exact:true}).waitFor()
  assert.equal(await input.inputValue(),'')
  await page.locator('.ys-events summary').click()
  assert.ok(await page.getByRole('link',{name:'demo/plot'}).isVisible())
  assert.equal(await page.getByText('secret-marker').count(),0)
  await btn('允许一次').click()
  await page.waitForFunction(()=>!document.querySelector('.wa-prompt:not([hidden])'))
  assert.equal(f.decisions.length,1)
  await input.fill('追加查询')
  await input.press('Enter')
  await btn('重新编辑').click()
  assert.equal(await input.inputValue(),'追加查询')
  await input.press('Enter')
  await btn('取消排队').click()
  assert.equal(f.turns.length,1)
  await btn('关闭流式输出').click()
  await input.fill('对比依赖')
  await btn('加入队列').click()
  f.finish()
  await page.waitForFunction(()=>queries.filter(([,repos])=>repos?.includes('demo/plot')).length===2)
  assert.equal(f.turns.length,2)
  assert.equal(f.turns[0].id,f.turns[1].id)
  assert.match(f.turns[0].text,/搜索 GitHub：图表/)
  assert.match(f.turns[0].text,/sample-text-attachment/)
  assert.doesNotMatch(f.turns[1].text,/sample-text-attachment/)
  assert.match(f.turns[1].text,/对比依赖/)
  assert.equal(await page.locator('.ys-events details').count(),1)
  await btn('新对话').click()
  await page.locator('.yn-intro').waitFor()
  await btn('对话历史').click()
  await page.locator('.ys-session').filter({hasText:'图表'}).click()
  await page.waitForFunction(()=>queries.at(-1)[0]==='对比依赖')
  await btn('回溯到此处').last().click()
  await page.waitForFunction(()=>document.querySelector('textarea').value==='对比依赖')
  assert.equal(await page.locator('.yn-user').count(),1)
  assert.deepEqual(errors,[])
})
