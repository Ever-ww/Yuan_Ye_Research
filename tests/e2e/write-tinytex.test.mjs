import assert from 'node:assert/strict'
import test from 'node:test'
import { returningUser } from '../fixtures/returning-user.mjs'
import { samplePDF } from '../fixtures/sample-pdf.mjs'
import { writeBrowser } from './write-browser.mjs'

test('Write 两种布局和设置共用 TinyTeX 安装进度，完成后仅在信任当前项目时继续编译', {
  timeout: 90000,
}, async t => {
  const { page, origin, mockApi, unexpected } = await writeBrowser(t, { width: 1440, height: 900 })
  await returningUser(page)
  await page.addInitScript(() => localStorage.setItem('yy.plugins.disabled.v1', JSON.stringify(['agent','read','note','skills'])))

  const project = { id:'paper', name:'TabR 论文', kind:'project', main:'main.tex', revision:'f'.repeat(32),
    parentId:null, modified:new Date().toISOString(), deleted:false, favorite:false }
  const source = String.raw`\documentclass{article}
\usepackage{amsmath}
\title{Retrieval for Tabular Learning}
\author{Anonymous Authors}
\begin{document}
\maketitle
\section{Introduction}
We study retrieval for tabular prediction.
\end{document}`
  const paper = '/api/write/projects/paper'
  const tinytex = { supported:true, id:'', state:'idle', downloaded:0, total:0, speed:0, error:'' }
  const info = () => ({ engines:tinytex.state === 'ready' ? ['pdflatex'] : [], synctex:false, tinytex })
  let starts = 0, hasPdf = false
  const result = () => ({ ok:hasPdf, hasPdf, revision:project.revision, issues:[], log:'' })
  const posts = []
  const takePosts = () => posts.splice(0)
  await mockApi(async ({ req, route, path, json }) => {
    if (req.method() === 'GET') {
      if (path === '/api/orca/status') return json({available:false,supported:true,running:false,installed:false})
      if (path === '/api/write/projects') return json([project])
      if (path === '/api/write/assistant') return json({bots:[],connected:false,hint:'',purpose:'论文助手'})
      if (path === '/api/write/skills/projects') return json({projects:[]})
      if (path === '/api/skills/library/bot-skills') return json({write:{state:'missing'}})
      if (path === '/api/write/compilers') return json(info())
      if (path === paper+'/files') return json({project,files:[{kind:'file',path:'main.tex',size:source.length}]})
      if (path === paper+'/file') return route.fulfill({contentType:'text/plain',body:source})
      if (path === paper+'/sync') return json({project,taskActive:false})
      if (path === paper+'/build') return json(result())
      if (path === paper+'/pdf' && hasPdf) return route.fulfill({contentType:'application/pdf',body:samplePDF()})
    }
    if (req.method() === 'POST' && req.headers()['x-yy-action'] === '1') {
      if (path === '/api/orca/diagnostics') return json({desktop:{installed:false},profile:'local-default',agents:[]})
      const body = req.postDataJSON()
      posts.push([path.split('/').at(-1),body])
      if (path === '/api/write/tinytex/install') {
        Object.assign(tinytex,{ id:String(++starts),state:'downloading',downloaded:64*2**20,total:100*2**20,speed:4*2**20,error:'' })
        return json(info())
      }
      if (path === '/api/write/tinytex/cancel') {
        tinytex.state = 'cancelled'
        return json(info())
      }
      if (path === paper+'/compile') {
        hasPdf = true
        return json(result())
      }
    }
    unexpected.push(req.method() + ' ' + path)
    return route.abort()
  })

  const button = (name, parent = page) => parent.getByRole('button', { name, exact:true })
  const shot = async label => {
    if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/write-tinytex-'+label+'.png'})
  }
  const preview = page.locator('.wp-preview')
  const install = button('一键安装 TinyTeX', preview)
  const configure = page.getByRole('dialog',{name:'配置 LaTeX 编译器'})
  const resume = configure.getByRole('checkbox',{name:'安装完成后继续编译当前项目'})
  const progress = page.getByRole('dialog',{name:'正在安装 TinyTeX'})
  const trust = button('信任并编译')
  const settings = page.getByRole('dialog',{name:'YY 设置 Write'})
  await page.goto(origin + '/index.html?plugin=write')
  await button(project.name).click()
  await page.locator('.cm-content').getByText('We study retrieval', {exact:false}).waitFor()
  for (const [mode,name] of [['draft','初稿模式'],['refine','微调模式']]) {
    await button(name).click()
    await install.waitFor()
    assert.equal(await page.locator('.ww-project').getAttribute('data-mode'),mode)
    const box = await preview.boundingBox(), action = await install.boundingBox()
    assert.ok(action.x >= box.x && action.y >= box.y && action.x+action.width <= box.x+box.width &&
      action.y+action.height <= box.y+box.height, '安装入口应在 PDF 预览区内')
    await shot(mode)
  }
  await button('编译').click()
  assert.ok(await resume.isChecked())
  assert.equal(await configure.getByRole('link').count(),0)
  await shot('confirm')
  await button('取消', configure).click()
  assert.deepEqual(posts,[])
  await install.click()
  await progress.getByText(/64%/).waitFor()
  await shot('download')
  await button('后台运行', progress).click()
  await button('初稿模式').click()
  await preview.getByText('64%').waitFor()
  await button('查看进度', preview).click()
  await button('取消下载', progress).click()
  await install.waitFor()
  assert.deepEqual(takePosts(),[['install',{}],['cancel',{id:'1'}]])

  await button('设置').click()
  const selector = page.getByLabel('选择设置页面')
  if ((await selector.inputValue()) !== 'write') await selector.selectOption({ label:'Write' })
  await button('一键安装 TinyTeX', settings).click()
  await progress.getByText('64%').waitFor()
  tinytex.state = 'error'
  tinytex.error = '网络连接中断'
  const failure = page.getByRole('dialog',{name:'TinyTeX 安装失败'})
  await failure.getByText('网络连接中断').waitFor()
  await button('重试', failure).click()
  await progress.waitFor()
  await button('取消下载', progress).click()
  await button('关闭设置').click()
  assert.deepEqual(takePosts(),[['install',{}],['install',{}],['cancel',{id:'3'}]])

  await button('编译').click()
  await resume.uncheck()
  await button('一键下载并安装',configure).click()
  await progress.getByText('64%').waitFor()
  tinytex.state = 'verifying'
  await progress.getByText('正在校验安装包').waitFor()
  assert.ok(await button('取消下载',progress).isHidden())
  Object.assign(tinytex, {state:'checking', recorded:500})
  await progress.getByText('正在生成卸载清单').waitFor()
  await progress.getByText('已记录 500 个文件').waitFor()
  tinytex.state = 'ready'
  await progress.waitFor({state:'hidden'})
  await preview.getByText('编译后在这里预览 PDF').waitFor()
  assert.ok(await trust.isHidden())
  assert.deepEqual(takePosts(),[['install',{}]])

  // Re-detect a missing engine on compile, even after an earlier success.
  tinytex.state = 'idle'
  await button('编译').click()
  assert.ok(await resume.isChecked())
  await button('一键下载并安装',configure).click()
  await button('后台运行',progress).click()
  await preview.getByText('64%').waitFor()
  tinytex.state = 'ready'
  await trust.waitFor()
  assert.deepEqual(takePosts(),[['install',{}]])
  await trust.click()
  await preview.locator('.wp-sheet canvas').first().waitFor()
  assert.equal(posts.length,1)
  const [compile] = takePosts()
  assert.equal(compile[0],'compile')
  assert.equal(compile[1].engine,'pdflatex')
  assert.equal(compile[1].revision,project.revision)
  assert.ok(await install.isHidden())

  // Existing previews have no progress card. An active project still needs
  // to observe completion in the background, with its original trust.
  const installOverPdf = async () => {
    tinytex.state = 'idle'
    await button('编译').click()
    await button('一键下载并安装', configure).click()
    await progress.getByText('64%').waitFor()
    await button('后台运行', progress).click()
    await preview.locator('.wp-sheet canvas').first().waitFor()
    assert.ok(await install.isHidden())
  }
  await installOverPdf()
  const compiled = page.waitForResponse(origin + paper + '/compile')
  tinytex.state = 'ready'
  await compiled
  await button('编译').waitFor()
  assert.deepEqual(takePosts(),[['install',{}],compile])

  // Leaving the project before installation finishes must not run its source.
  await installOverPdf()
  await button('项目库').click()
  await button('导入 ZIP').waitFor()
  const complete = page.waitForResponse(async response =>
    response.url() === origin + '/api/write/compilers' && (await response.json()).tinytex.state === 'ready')
  tinytex.state = 'ready'
  await complete
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.deepEqual(takePosts(),[['install',{}]])
  assert.deepEqual(unexpected,[])
})
