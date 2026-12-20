import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer, preview } from 'vite'
import { samplePDF } from '../fixtures/sample-pdf.mjs'

test('在真实 Read 文库上传测试 PDF，选区写入 Note 后刷新可定位到两条笔记', {
  timeout:90000,
  skip:!existsSync('backend/src/note/frontend/vendor/MANIFEST.json') || !existsSync('.venv'),
}, async t => {
  const data = await mkdtemp(join(tmpdir(),'yy-annotation-vault-'))
  const env = { YY_NOTE_DATA:join(data,'vault'), YY_READ_DATA:join(data,'read'),
    YY_WRITE_DATA:join(data,'write'), YY_SKILLS_DATA:join(data,'skills'), YY_READ_ORCA_DISABLED:'1',
    YY_READ_PORT:'0', YY_NOTE_PORT:'0', YY_WRITE_PORT:'0', YY_SKILLS_PORT:'0' }
  const previous = { ...process.env }
  for (const key of Object.keys(previous)) if (/^YY_(READ|NOTE|WRITE|SKILLS|SHARED_SKILLS)_/.test(key)) delete process.env[key]
  Object.assign(process.env,env)
  let server, browser
  t.after(async () => {
    await browser?.close()
    await server?.close()
    for (const key of Object.keys(env)) delete process.env[key]
    Object.assign(process.env,previous)
    await rm(data,{recursive:true,force:true,maxRetries:10,retryDelay:200})
  })
  const listen = {host:'127.0.0.1',port:0,strictPort:false,hmr:false}
  if (process.env.YY_TEST_PREVIEW) server = await preview({preview:listen})
  else {
    server = await createServer({server:listen,cacheDir:join(data,'vite'),logLevel:'error'})
    await server.listen()
  }
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  browser = await chromium.launch({executablePath:process.env.YY_TEST_CHROMIUM || undefined})
  const page = await browser.newPage({viewport:{width:1440,height:920}})
  await returningUser(page)
  page.setDefaultTimeout(16000)
  await page.route('**/*',route=>{
    const {origin:target,pathname} = new URL(route.request().url())
    if (target !== origin) return route.abort()
    if (pathname.startsWith('/api/orca/')) return route.fulfill({json:{available:false}})
    if (pathname === '/api/read/providers') return route.fulfill({json:[]})
    return route.continue()
  })
  const button = name => page.getByRole('button',{name,exact:true})
  const paper = page.getByRole('option',{name:'sample.pdf',exact:true})
  await page.goto(origin)
  await button('Read').click()
  await button('上传文件').click({trial:true})
  await page.locator('.rl-library input[type=file]').setInputFiles([
    {name:'sample.pdf',mimeType:'application/pdf',buffer:samplePDF()},
  ])
  await paper.dblclick()
  for (const [quote,text] of [['Research on sparse','第一条想法'],['A second column','第二条想法']]) {
    await page.locator('.yy-pdf-page[data-page-number="1"] .textLayer').getByText(quote,{exact:true}).evaluate(el=>{
      const range=document.createRange()
      range.selectNodeContents(el)
      window.getSelection().removeAllRanges()
      window.getSelection().addRange(range)
    })
    await button('记笔记').click()
    await page.getByRole('textbox',{name:'笔记内容'}).fill(text)
    const saved = page.waitForResponse(r=>r.url().includes('/api/note/read-notes/') && r.request().method()==='POST')
    await button('保存笔记').click()
    const response = await saved
    assert.equal(response.status(),200,await response.text())
    await button('编辑笔记').waitFor()
    await button('收起').click()
  }
  const folder = join(env.YY_NOTE_DATA,'个人笔记','Read个人笔记')
  const files = (await readdir(folder)).filter(name=>name.endsWith('.md'))
  assert.equal(files.length,1)
  const content = await readFile(join(folder,files[0]),'utf8')
  assert.match(content,/Research on sparse[\s\S]+第一条想法[\s\S]+A second column[\s\S]+第二条想法/)
  await page.reload()
  await button('Read').click()
  await paper.dblclick()
  await button('展开笔记').nth(1).waitFor()
  await page.locator('.rn-pin[data-side="right"]:visible').click()
  await page.getByRole('dialog',{name:'选段笔记'}).getByText('第二条想法',{exact:true}).waitFor()
})

test('Read 手写笔记在确认后保存，支持停用、重试、并发冲突、刷新、双栏缩放和从目录定位', {
  timeout: 75000,
}, async t => {
  const data = await mkdtemp(join(tmpdir(), 'yy-read-notes-'))
  let server, browser
  t.after(async () => {
    await browser?.close()
    await server?.close()
    await rm(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  const listen = { host: '127.0.0.1', port: 0, strictPort: false, hmr: false }
  if (process.env.YY_TEST_PREVIEW) server = await preview({ preview: listen })
  else {
    server = await createServer({ server: listen, cacheDir: join(data, 'vite'), logLevel: 'error' })
    await server.listen()
  }
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  const page = await browser.newPage({ viewport: {width:1440, height:920}, serviceWorkers:'block' })
  await returningUser(page)
  page.setDefaultTimeout(9000)
  const errors = [], posts = [], saved = new Map()
  const pdf = samplePDF()
  const item = { id:'a'.repeat(32), name:'sample.pdf', title:'Demo', kind:'pdf', parentId:null,
    bookmarks:[], size:pdf.length, pages:12, modified:new Date().toISOString(), deleted:false }
  const resource = '/api/read/items/' + item.id
  let requests = 0, stopped = true
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url()), path = url.pathname
    const json = (json, status = 200) => route.fulfill({ json, status })
    if (url.origin === origin) {
      if (path === resource && request.method() === 'PATCH') return json(item)
      if (path === '/api/note/read-notes/' + item.id) {
        requests++
        if (request.method() === 'GET') return stopped ? json({detail:'已停止'},503) : json({items:[...saved.values()]})
        if (request.method() === 'POST' && request.headers()['x-yy-action'] === '1') {
          const body = request.postDataJSON()
          posts.push(body)
          if (stopped) return json({detail:'已停止'},503)
          const {id, page, rects, quote, text, previousText} = body
          if (previousText !== saved.get(id)?.text) return json({detail:'笔记已有更新。'},409)
          saved.set(id, {id, page, rects, quote, text, createdAt:'2026-12-21T09:00:00+08:00'})
          return json(saved.get(id))
        }
      }
      if (request.method() === 'GET') {
        if (!path.startsWith('/api/')) return route.continue()
        if (path === '/api/orca/status') return json({available:false})
        if (path === '/api/read/providers') return json([{id:'google',name:'Google 翻译',models:[],kind:'engine'}])
        if (path === '/api/read/xiaoshi') return json({state:'missing',hint:'未创建'})
        if (path === '/api/read/xiaoshi/live') return json({connected:false})
        if (path === '/api/read/items') return json([item])
        if (path === resource + '/pdf') return route.fulfill({contentType:'application/pdf', body:pdf})
        if (path === resource + '/annotations') return json([])
      }
    }
    errors.push(path)
    return route.abort()
  })
  const button = name => page.getByRole('button', {name,exact:true})
  const box = page.getByRole('dialog', {name:'选段笔记'})
  const field = box.getByRole('textbox', {name:'笔记内容'})
  const sheet = page.locator('.yy-pdf-page[data-page-number="1"]')
  const line = text => sheet.locator('.textLayer').getByText(text, {exact:true})
  const left = 'Research on sparse', right = 'A second column'
  const open = async () => {
    await button('Read').click()
    await page.getByRole('option', {name:item.name,exact:true}).dblclick()
    await line(left).waitFor()
  }
  const select = async text => {
    await line(text).evaluate(el => {
      const range = new Range()
      range.selectNodeContents(el)
      window.getSelection().removeAllRanges()
      window.getSelection().addRange(range)
    })
    await button('记笔记').click()
    await box.waitFor()
  }
  const pin = side => page.locator('.rn-pin[data-side="' + side + '"]:visible')
  await page.goto(origin)
  await page.evaluate(() => localStorage.setItem('yy.plugins.disabled.v1','["note"]'))
  await open()
  await select(left)
  await field.fill('长'.repeat(8001))
  await box.getByText('笔记不能超过 8000 字。').waitFor()
  assert.ok(await button('保存笔记').isDisabled())
  await field.fill('第一条\n<svg onload="throw 1">')
  assert.ok(await button('保存笔记').isDisabled())
  assert.equal(requests,0)
  await page.evaluate(() => localStorage.removeItem('yy.plugins.disabled.v1'))
  await button('重新读取').click()
  await box.getByText(/插件管理/).waitFor()
  assert.equal(requests,1)
  stopped = false
  await button('重新读取').click()
  await button('收起').click()
  await button('继续编辑笔记').click()
  assert.match(await field.inputValue(),/第一条/)
  assert.equal(posts.length,0)
  await button('保存笔记').click()
  await button('编辑笔记').waitFor()
  assert.equal(await box.locator('.rn-body svg').count(),0)
  const first = posts[0]
  assert.match(first.id,/^[a-f0-9]{32}$/)
  assert.equal(first.title,item.title)
  assert.equal(first.filename,item.name)
  assert.equal(first.quote,left)
  assert.equal(first.page,1)
  assert.ok(first.rects.every(r => r.page === 1 && r.x > 0 && r.x < 0.5 && r.w > 0 && r.h > 0))
  assert.equal(first.previousText,undefined)
  await button('收起').click()
  await select(right)
  await field.fill('右栏注释')
  if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/read-note-input.png'})
  await field.press('Control+Enter')
  await button('编辑笔记').waitFor()
  await button('收起').click()
  assert.equal(saved.size,2)
  await page.reload()
  await open()
  await pin('left').waitFor()
  await pin('right').waitFor()
  await button('放大').click()
  await line(left).waitFor()
  const run = await line(left).boundingBox()
  const marker = await sheet.locator('[data-note-id="' + first.id + '"] i').first().boundingBox()
  assert.ok(Math.abs(marker.x-run.x)<3 && Math.abs(marker.width-run.width)<3)
  await pin('left').click()
  await button('编辑笔记').click()
  await field.fill('我的修改')
  saved.get(first.id).text = '其他窗口的修改'
  await button('保存笔记').click()
  await box.getByText('笔记已有更新。').waitFor()
  assert.equal(await field.inputValue(),'我的修改')
  await button('重新读取').click()
  await box.getByText(/其他窗口的修改/).waitFor()
  assert.equal(await field.inputValue(),'我的修改')
  assert.equal(posts.length,3)
  await field.fill('合并后的内容')
  await button('保存笔记').click()
  await button('编辑笔记').waitFor()
  assert.equal(posts.at(-1).previousText,'其他窗口的修改')
  assert.equal(saved.get(first.id).text,'合并后的内容')
  await button('收起').click()
  await button('下一页').click()
  await pin('right').waitFor({state:'hidden'})
  await button('目录').click()
  await button('笔记列表').click()
  await page.getByRole('button',{name:/右栏注释/}).click()
  await box.getByText('右栏注释').waitFor()
  await sheet.locator('[data-current] i').first().waitFor()
  if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/read-note-located.png'})
  await box.press('Escape')
  await pin('right').waitFor()
  await page.setViewportSize({width:320,height:568})
  await page.reload()
  await open()
  await select(right)
  await button('编辑笔记').click()
  await field.fill('再补充一句。')
  if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/read-note-phone.png'})
  for (const control of [box,field,button('保存笔记')]) {
    const rect = await control.boundingBox()
    assert.ok(rect.x >= 0 && rect.x + rect.width <= 320 && rect.y >= 0 && rect.y + rect.height <= 568)
  }
  await button('取消').click()
  await box.getByText('右栏注释').waitFor()
  assert.equal(posts.length,4)
  assert.deepEqual(errors,[])
})
