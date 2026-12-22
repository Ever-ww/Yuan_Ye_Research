import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer, preview } from 'vite'
import { samplePDF } from '../fixtures/sample-pdf.mjs'

const sentence = 'Sparse attention reduces the cost of processing long sequences.'

async function openGuideSettings(page) {
  // The default Agent settings can mount before the user switches sections.
  // Only allow that single, bodyless environment check during this interaction.
  const url = new URL('/api/orca/diagnostics',page.url()).href
  const inspect = route => {
    const req = route.request()
    if (req.method() !== 'POST' || req.postData() !== null) return route.fallback()
    return route.fulfill({json:{desktop:{installed:false},profile:'local-default',agents:[]}})
  }
  await page.route(url,inspect,{times:1})
  await page.locator('[data-guide="shell-settings"]').click()
  await page.getByLabel('选择设置页面').selectOption({label:'入门指南'})
  await page.unroute(url,inspect)
}

async function reader(t, allowUpload = false, library = []) {
  const data = await mkdtemp(join(tmpdir(), 'yy-tour-read-'))
  let server, browser
  t.after(async () => {
    await browser?.close()
    await server?.close()
    await rm(data, {recursive:true, force:true, maxRetries:10, retryDelay:200})
  })
  const listen = {host:'127.0.0.1', port:0, strictPort:false, hmr:false}
  if (process.env.YY_TEST_PREVIEW) server = await preview({ preview: listen })
  else {
    server = await createServer({server:listen, cacheDir:join(data,'vite'), logLevel:'error'})
    await server.listen()
  }
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  browser = await chromium.launch({executablePath: process.env.YY_TEST_CHROMIUM || undefined})
  const page = await browser.newPage({viewport:{width:1440,height:920}, serviceWorkers:'block'})
  page.setDefaultTimeout(9000)
  const errors = [], uploads = []
  const sample = samplePDF()
  const paper = { id:'a'.repeat(32), name:'author.pdf', kind:'pdf', parentId:null,
    bookmarks:[], size:sample.length, pages:12, modified:new Date().toISOString(), deleted:false }
  const resource = '/api/read/items/' + paper.id
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(() => {
    if (!localStorage.getItem('yy.tours.v1')) localStorage.setItem('yy.tours.v1', JSON.stringify({global:{state:'done'}}))
  })
  // No request can reach real Read, Note, an external translation engine or a Bot.
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname
    const json = json => route.fulfill({json})
    if (url.origin === origin) {
      if (req.method() === 'GET') {
        if (!path.startsWith('/api/')) return route.continue()
        if (path === '/api/orca/status') return json({available:false})
        if (path === '/api/read/providers') return json([{id:'google',name:'Google 翻译',models:[],kind:'engine',configured:true}])
        if (path === '/api/read/xiaoshi') return json({state:'ready',agent:'codex',model:'example',revision:'test'})
        if (path === '/api/read/items') return json(uploads.length ? [paper] : library)
        if (uploads.length && path === resource + '/pdf') return route.fulfill({contentType:'application/pdf',body:sample})
        if (uploads.length && path === resource + '/annotations') return json([])
        if (uploads.length && path === '/api/note/read-notes/' + paper.id) return json({items:[]})
        if (uploads.length && path === '/api/read/xiaoshi/live') return json({connected:false})
      }
      if (allowUpload && req.method() === 'POST' && path === '/api/read/files') {
        uploads.push(req.postDataBuffer())
        return json(paper)
      }
      if (uploads.length && req.method() === 'PATCH' && path === resource) return json(paper)
    }
    errors.push(req.method() + ' ' + path)
    return route.abort()
  })
  await page.goto(origin + '/?plugin=read')
  const guide = page.getByRole('dialog',{name:'入门引导',exact:true})
  const button = name => page.getByRole('button',{name,exact:true})
  await guide.getByText('从一篇论文开始').waitFor()
  const pointsTo = id => page.waitForFunction(id=>{
    const control = document.querySelector('[data-guide="' + id + '"]')
    const ring = document.querySelector('.yy-tour-ring:not([hidden])')
    if (!control || !ring) return false
    const box = control.getBoundingClientRect(), rect = ring.getBoundingClientRect()
    return Math.abs(box.x - rect.x) <= 6 && Math.abs(box.y - rect.y) <= 6 &&
      Math.abs(box.width - rect.width) <= 11 && Math.abs(box.height - rect.height) <= 11
  },id)
  return {page, guide, button, errors, uploads, sample, pointsTo}
}

test('Read 示例 PDF 真实划词、对照、笔记和小释问答仅在标签中演练，关闭清空', {timeout:70000}, async t => {
  const {page, guide, button, errors} = await reader(t)
  await button('使用示例论文').click()
  await guide.getByText('在标签之间切换').waitFor()
  const example = page.getByRole('tabpanel',{name:'示例论文.pdf'})
  const line = example.locator('.textLayer').getByText(sentence,{exact:true})
  await line.waitFor()
  await button('下一步').click()
  await guide.getByText('选中一句原文').waitFor()
  const select = async () => {
    await line.evaluate(el => {
      const range = new Range()
      range.selectNodeContents(el)
      window.getSelection().removeAllRanges()
      window.getSelection().addRange(range)
    })
    await button('记笔记').waitFor()
  }
  await select()
  await guide.getByText('对照译文与原文').waitFor()
  assert.equal(await example.locator('.rt-input').textContent(),sentence)
  assert.equal(await example.locator('.rt-output').textContent(),'稀疏注意力降低了处理长序列的成本。')
  if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/tour-read-translate.png'})
  await button('下一步').click()
  await guide.getByText('写下第一条笔记').waitFor()
  await button('记笔记').click()
  const note = page.getByRole('textbox',{name:'笔记内容'})
  await note.fill('demo-marker 比较不同窗口的耗时')
  if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/tour-read-note.png'})
  await button('保存笔记').click()
  await guide.getByText('从笔记回到原文').waitFor()
  await button('完成引导').click()
  await button('收起').click()
  await button('展开笔记').click()
  await example.getByText('demo-marker 比较不同窗口的耗时',{exact:true}).waitFor()
  await button('收起').click()
  await button('添加书签').click()
  await button('移除书签').waitFor()
  await select()
  await button('高亮颜色').click()
  // Re-select the same line before the reader sees an empty selection,
  // as when the browser coalesces two rapid selectionchange notifications.
  await line.evaluate(el=>{
    function reselect() {
      const selection=window.getSelection()
      if (!selection.isCollapsed) return
      document.removeEventListener('selectionchange',reselect,true)
      const range=new Range()
      range.selectNodeContents(el)
      selection.addRange(range)
    }
    document.addEventListener('selectionchange',reselect,true)
  })
  await button('高亮为绿色').click()
  await example.locator('.yy-pdf-highlight i').first().waitFor()
  await button('记笔记').waitFor()
  await button('取消高亮').waitFor()
  await button('问一问小释').click()
  await page.getByRole('textbox',{name:'向小释提问'}).fill('demo-question 为什么需要的比较更少？')
  await button('发送问题').click()
  await example.getByText('预设回答',{exact:true}).waitFor()
  await button('收起').click()
  await button('关闭 示例论文.pdf').click()
  await example.waitFor({state:'detached'})
  assert.equal(await page.locator('.rl-list [role=option]').count(),0)
  const store = await page.evaluate(() => JSON.stringify([localStorage,sessionStorage]))
  assert.doesNotMatch(store,/demo-marker|demo-question|yy\.read\.highlightColor/)
  await page.reload()
  await button('上传文件').waitFor()
  assert.ok(await guide.isHidden())
  assert.deepEqual(errors,[])
})

test('Read 引导只在上传成功后前进，双击真实论文后继续划词步骤', {timeout:60000}, async t => {
  const {page, guide, button, errors, uploads, sample, pointsTo} = await reader(t,true)
  const picker = page.waitForEvent('filechooser')
  await button('上传文件').click()
  const chooser = await picker
  assert.equal(uploads.length,0)
  await guide.getByText('从一篇论文开始').waitFor()
  await chooser.setFiles({name:'author.pdf',mimeType:'application/pdf',buffer:sample})
  await guide.getByText('在标签之间切换').waitFor()
  assert.equal(uploads.length,1)
  assert.ok(uploads[0].includes(sample))
  await page.getByRole('option',{name:'author.pdf',exact:true}).dblclick()
  await guide.getByText('选中一句原文').waitFor()
  await page.locator('.textLayer').getByText('Research on sparse',{exact:true}).first().waitFor()
  await button('跳过引导').click()
  await guide.waitFor({state:'hidden'})
  assert.equal(await page.locator('.read-example').count(),0)
  // Replay from a document. The instruction and its target must agree,
  // then follow the user switching between the library and the open PDF.
  await openGuideSettings(page)
  await page.locator('.yt-row').filter({hasText:'Read'}).getByText('重新体验').click()
  await guide.getByText('从当前论文开始').waitFor()
  await pointsTo('read-home')
  if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/tour-read-paper.png'})
  await page.getByRole('tab',{name:'文献库'}).click()
  await guide.getByText('从一篇论文开始').waitFor()
  await pointsTo('read-upload')
  await page.getByRole('tab',{name:'author.pdf'}).click()
  await guide.getByText('从当前论文开始').waitFor()
  await button('下一步').click()
  await pointsTo('read-tabs')
  await button('下一步').click()
  await pointsTo('read-page')
  await button('关闭引导').click()
  assert.equal(uploads.length,1)
  assert.deepEqual(errors,[])
})

test('没有论文时可跳过、拖动及恢复引导，在文件夹列表中可直接打开示例', {timeout:60000}, async t=>{
  const folder = {id:'b'.repeat(32),name:'deep learning',kind:'folder',parentId:null,modified:new Date().toISOString()}
  const {page, guide, button, errors, uploads, pointsTo}=await reader(t,false,[folder])
  await page.getByRole('option',{name:folder.name}).waitFor()
  await button('下一步').click()
  await guide.getByText('在标签之间切换').waitFor()
  await pointsTo('read-open')
  const visibleActions = () => page.waitForFunction(()=>{
    const footer = document.querySelector('.yy-tour-card footer')
    return footer && [...footer.querySelectorAll('button')].every(el=>{
      const r=el.getBoundingClientRect()
      return r.left>=0 && r.top>=0 && r.right<=innerWidth && r.bottom<=innerHeight &&
        el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))
    })
  })
  await visibleActions()
  if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/tour-read-folder.png'})
  await button('打开文献').click()
  await pointsTo('read-chooser')
  await visibleActions()
  await button('打开文献').click()
  await pointsTo('read-open')
  const bar = guide.locator('.yt-top')
  const box = await bar.boundingBox()
  await page.mouse.move(box.x+20,box.y+12)
  await page.mouse.down()
  await page.mouse.move(box.x+220,box.y+170,{steps:5})
  await page.mouse.up()
  await page.waitForFunction(left=>document.querySelector('.yy-tour-card').offsetLeft>left+150, box.x)
  await visibleActions()
  await page.setViewportSize({width:320,height:240})
  await visibleActions()
  await button('下一步').click()
  await guide.getByText('选中一句原文').waitFor()
  await visibleActions()
  if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/tour-read-compact.png'})
  await page.keyboard.press('Escape')
  await guide.waitFor({state:'hidden'})
  await page.setViewportSize({width:1090,height:620})
  await page.reload()
  await openGuideSettings(page)
  await page.locator('.yt-row').filter({hasText:'Read'}).getByText('继续').click()
  await guide.getByText('选中一句原文').waitFor()
  await button('使用示例论文').click()
  await pointsTo('read-page')
  await guide.getByText('选中一句原文').waitFor()
  await button('跳过引导').click()
  await guide.waitFor({state:'hidden'})
  assert.equal(uploads.length,0)
  assert.deepEqual(errors,[])
})

test('窄屏可以打开示例和写笔记，从入门指南清理后不留练习标签', {timeout:60000}, async t => {
  const {page, guide, button, errors} = await reader(t)
  await page.setViewportSize({width:390,height:740})
  await button('使用示例论文').click()
  await guide.getByText('在标签之间切换').waitFor()
  await button('下一步').click()
  const line = page.locator('.textLayer').getByText(sentence,{exact:true})
  await line.waitFor()
  await line.evaluate(el => {
    const range = new Range()
    range.selectNodeContents(el)
    window.getSelection().removeAllRanges()
    window.getSelection().addRange(range)
  })
  await guide.getByText('对照译文与原文').waitFor()
  await button('下一步').click()
  await button('记笔记').click()
  await page.getByRole('textbox',{name:'笔记内容'}).fill('练习草稿')
  if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/tour-read-small.png'})
  await button('保存笔记').click()
  await button('完成引导').click()
  await page.locator('.read-workspace').evaluate(el => {
    el.dispatchEvent(new CustomEvent('yy:open-settings',{bubbles:true,detail:{id:'@guides'}}))
  })
  await button('清理示例数据').click()
  await button('关闭设置').click()
  await button('上传文件').waitFor()
  assert.equal(await page.locator('.read-example').count(),0)
  assert.deepEqual(errors,[])
})
