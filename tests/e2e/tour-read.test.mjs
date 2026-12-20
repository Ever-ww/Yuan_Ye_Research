import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer, preview } from 'vite'
import { samplePDF } from '../fixtures/sample-pdf.mjs'

const sentence = 'Sparse attention reduces the cost of processing long sequences.'

async function reader(t, allowUpload = false) {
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
        if (path === '/api/read/items') return json(uploads.length ? [paper] : [])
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
  return {page, guide, button, errors, uploads, sample}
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
  await button('高亮为绿色').click()
  await example.locator('.yy-pdf-highlight i').first().waitFor()
  await select()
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
  const {page, guide, button, errors, uploads, sample} = await reader(t,true)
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
