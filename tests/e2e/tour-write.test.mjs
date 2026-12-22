import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { samplePDF } from '../fixtures/sample-pdf.mjs'
import { pdfStandardFonts } from '../../vite.config.mjs'

test('Write 引导只在手动确认后编译示例，关闭后恢复项目库，未安装时可查阅 TinyTeX', {
  timeout: 90000,
}, async t => {
  const { output } = await build({
    root: fileURLToPath(new URL('../../frontend/', import.meta.url)),
    configFile: false, publicDir: false, logLevel: 'error', build: { write: false, minify: false },
  })
  const files = new Map(output.map(file => ['/' + file.fileName, file]))
  const mime = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css',
    png: 'image/png', svg: 'image/svg+xml' }
  const origin = 'http://127.0.0.1:5173'
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1370, height: 850 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(8000)
  const unexpected = [], posts = []
  let engines = []
  const project = { id: 'normal', name:'已打开的论文', kind:'project', main:'main.tex', revision:'f'.repeat(32),
    parentId:null, modified:new Date().toISOString(), deleted:false, favorite:false }
  let restore = false
  page.on('pageerror', error => unexpected.push(error.message))
  await page.addInitScript(() => {
    if (window !== top || localStorage.getItem('yy.tours.v1')) return
    localStorage.setItem('yy.tours.v1', JSON.stringify({ global: { state: 'done' } }))
    localStorage.setItem('yy.plugins.disabled.v1', JSON.stringify(['agent', 'read', 'note', 'skills']))
  })
  // The actual ZIP, compiler and import preview are tested by test_walkthrough.py.
  // Intercept every browser request. A request for a project, a Bot or an
  // external installation URL without a user click is a test failure.
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname
    const json = body => route.fulfill({ json: body })
    if (url.origin === origin && req.method() === 'GET') {
      const item = files.get(path)
      if (item) return route.fulfill({ contentType: mime[path.split('.').at(-1)] || 'application/octet-stream',
        body: item.type === 'chunk' ? item.code : Buffer.from(item.source) })
      if (path.startsWith('/pdfjs/standard_fonts/')) {
        const source = pdfStandardFonts.get(path.slice('/pdfjs/standard_fonts/'.length))
        if (source) return route.fulfill({ body: await readFile(source) })
      }
      if (path === '/api/write/projects') return json(restore ? [project] : [])
      if (restore) {
        if (path === '/api/write/assistant') return json({bots:[],connected:false,hint:'',purpose:'论文助手'})
        if (path === '/api/write/projects/normal/files') return json({project, files:[{kind:'file',path:'main.tex',size:12}]})
        if (path === '/api/write/projects/normal/file') return route.fulfill({contentType:'text/plain',body:'original tex'})
        if (path === '/api/write/projects/normal/build') return json({ok:false,hasPdf:false,issues:[]})
        if (path === '/api/write/projects/normal/sync') return json({project,taskActive:false})
      }
      if (path === '/api/write/compilers') return json({ engines })
      if (path === '/api/write/sample') return json({ main: 'main.tex', files: {
        'main.tex': '\\documentclass{article}\nSparse attention reduces the cost of processing long sequences.',
        'sections/analysis.tex': '\\section{Counting attention pairs}',
      } })
      if (path === '/api/write/sample.zip') return route.fulfill({
        contentType: 'application/zip', body: Buffer.from('sample-archive'),
      })
    }
    if (url.origin === origin && path === '/api/write/sample/compile' && req.method() === 'POST') {
      posts.push({ action: req.headers()['x-yy-action'], body: req.postDataJSON() })
      return route.fulfill({ contentType: 'application/pdf', body: samplePDF() })
    }
    unexpected.push(req.method() + ' ' + path)
    return route.abort()
  })
  const guide = page.getByRole('dialog', { name: '入门引导', exact: true })
  const step = title => guide.getByText(title, { exact: true }).waitFor()
  const navigate = name => guide.getByRole('button', { name, exact: true }).click()
  const pointsTo = id => page.waitForFunction(id => {
    const control = document.querySelector('[data-guide="' + id + '"]')
    const ring = document.querySelector('.yy-tour-ring:not([hidden])')
    if (!control || !ring) return false
    const box = control.getBoundingClientRect(), rect = ring.getBoundingClientRect()
    return Math.abs(box.x - rect.x) <= 6 && Math.abs(box.y - rect.y) <= 6 &&
      Math.abs(box.width - rect.width) <= 11 && Math.abs(box.height - rect.height) <= 11
  }, id)
  const button = name => page.getByRole('button', { name, exact: true })
  const example = page.locator('.ww-sample')
  const go = async (title, target) => {
    await navigate('下一步')
    await step(title)
    await pointsTo(target)
  }
  const checkLayout = async (label) => {
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({width, height:780})
      await page.waitForFunction(() => {
        const card = document.querySelector('.yy-tour-card').getBoundingClientRect()
        const view = document.querySelector('.ww-sample')
        const ring = document.querySelector('.yy-tour-ring:not([hidden])')
        return card.left >= 0 && card.right <= innerWidth && card.bottom <= innerHeight &&
          view.scrollWidth <= view.clientWidth && !!ring
      })
      if (label === 'preview') {
        await page.waitForFunction(() => {
          const doc = document.querySelector('.ww-sample .wp-area')
          const sheet = doc.querySelector('.wp-sheet')
          if (!sheet?.querySelector('canvas') || !sheet.querySelector('.wp-text')) return false
          const width = doc.clientWidth - Math.min(100,Math.max(26,doc.clientWidth * .1))
          return Math.abs(sheet.clientWidth - width) <= 2 &&
            Math.abs(sheet.clientHeight - sheet.clientWidth * 792 / 612) <= 2
        })
      }
      if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/yy-write-tour-'+label+'-'+width+'.png'})
    }
  }
  const replay = async (mode = '重新体验') => {
    await page.locator('.ww-library').first().evaluate(el =>
      el.dispatchEvent(new CustomEvent('yy:open-settings', {bubbles:true,detail:{id:'@guides'}})))
    await page.locator('.yt-row').filter({hasText:'Write'}).getByText(mode, { exact:true }).click()
  }
  const exited = async () => {
    await page.locator('.yy-tour-practice').waitFor({state:'detached'})
    await guide.waitFor({state:'hidden'})
    assert.equal(await example.count(),0)
    assert.equal(await button('示例论文').count(),0)
    assert.equal(await button('打开示例论文').count(),0)
  }
  const phrase = 'Sparse attention reduces the cost of processing long sequences.'
  await page.goto(origin + '/index.html?plugin=write')
  await step('从项目库开始写作')
  await pointsTo('write-sample-start')
  assert.equal(await example.count(),0)
  await go('找到论文主文件', 'write-source-files')
  await example.locator('.wp-sheet .wp-text').first().waitFor()
  await checkLayout('source')
  await navigate('上一步')
  await pointsTo('write-sample-start')
  assert.ok(await example.isHidden())
  await navigate('下一步')
  await button('项目文件').click()
  await pointsTo('write-sample-tree')
  await button('sections/analysis.tex').click()
  await pointsTo('write-sample-options')
  assert.match(await example.locator('.cm-content').textContent(), /Counting attention pairs/)
  await button('编译设置').click()
  await pointsTo('write-engine')
  const install = page.getByRole('link', {name:/安装 TinyTeX/})
  assert.match(await install.getAttribute('href'), /^https:\/\/github.com\/rstudio\/tinytex-releases/)
  assert.ok(await button('编译').isDisabled())
  // The pre-rendered PDF is available even without a TeX installation.
  await go('核对编译结果','write-sample-pdf')
  await checkLayout('preview')
  const downloadPDF = page.getByRole('link',{name:'下载 PDF'})
  const [packaged] = await Promise.all([page.waitForEvent('download'), downloadPDF.click()])
  assert.ok((await readFile(await packaged.path())).toString().startsWith('%PDF'))
  await go('导出整个项目', 'write-download')
  await go('切换到微调模式', 'write-sample-refine')
  await button('微调模式').click()
  await pointsTo('write-sample-quote')
  assert.equal(await example.getAttribute('data-mode'), 'refine')
  await checkLayout('quote')
  await button('翻译').click()
  await example.getByText(/示例译文/).waitFor()
  await button('引用').click()
  await pointsTo('write-sample-input')
  assert.equal(await example.locator('.wa-quote span').textContent(),phrase)
  assert.match(await example.getByLabel('输入写作要求').inputValue(),/更简洁/)
  assert.ok(await button('示例不会发送消息').isDisabled())
  await checkLayout('compose')
  await navigate('完成引导')
  await exited()
  assert.deepEqual(posts,[])
  await button('导入 ZIP').waitFor()

  await replay()
  await pointsTo('write-sample-start')
  await navigate('下一步')
  await pointsTo('write-source-files')
  await navigate('下一步')
  await pointsTo('write-sample-options')
  await button('编译设置').click()
  await page.getByLabel('示例编译器').getByText('未安装').waitFor({state:'attached'})
  engines = ['pdflatex','xelatex']
  await button('重新检测编译环境').click()
  await page.getByLabel('示例编译器').selectOption('xelatex')
  await page.locator('.ww-root:not(.yy-tour-practice .ww-root) .ww-library').evaluate(el =>
    el.dispatchEvent(new CustomEvent('write:compiled',{bubbles:true})))
  await step('按模板选择编译器')
  assert.deepEqual(posts,[])
  await button('编译').click()
  await pointsTo('write-sample-pdf')
  await example.locator('.wp-sheet canvas').first().waitFor()
  assert.deepEqual(posts, [{action:'1',body:{engine:'xelatex'}}])
  const pdf = await downloadPDF.getAttribute('href')
  assert.ok(pdf.startsWith('blob:'))
  await go('导出整个项目', 'write-download')
  const [zip] = await Promise.all([page.waitForEvent('download'),button('导出项目').click()])
  assert.equal(zip.suggestedFilename(),'Sparse-Attention.zip')
  assert.equal((await readFile(await zip.path())).toString(),'sample-archive')
  await pointsTo('write-sample-refine')
  await button('关闭示例').click()
  await exited()
  assert.equal(await page.evaluate(url=>fetch(url).then(()=>true,()=>false),pdf),false)
  await replay('继续')
  await pointsTo('write-sample-refine')
  await navigate('下一步')
  await navigate('下一步')
  await pointsTo('write-sample-input')
  assert.equal(await example.locator('.wa-quote span').textContent(),phrase)
  await navigate('跳过引导')
  await exited()
  await page.reload()
  await button('导入 ZIP').waitFor()
  await exited()
  await replay()
  await navigate('下一步')
  await example.evaluate(el=>el.dispatchEvent(new CustomEvent('yy:open-settings', {bubbles:true,detail:{id:'@guides'}})))
  await button('清理示例数据').click()
  await exited()
  for (const title of ['论文编辑与编译','用小编修改论文','项目技能和笔记']) {
    await page.locator('.ww-library').first().evaluate(el =>
      el.dispatchEvent(new CustomEvent('yy:open-settings', {bubbles:true,detail:{id:'@guides'}})))
    const topic = page.locator('.yt-entry').filter({hasText:'Write'})
    await topic.locator('summary').click()
    await topic.getByText(title,{exact:false}).click()
    await pointsTo('write-create')
    await guide.getByText(/先打开已有项目/).waitFor()
    await navigate('跳过引导')
  }
  restore = true
  await page.evaluate(() => {
    localStorage.setItem('yy.write.tabs', JSON.stringify(['normal']))
    localStorage.setItem('yy.write.active', JSON.stringify('normal'))
    localStorage.setItem('yy.write.normal.mode', JSON.stringify('refine'))
    localStorage.setItem('yy.tours.v1', JSON.stringify({global:{state:'done'},write:{state:'skipped'}}))
  })
  await page.reload()
  const original = page.locator('.ww-project:not(.ww-sample)')
  await original.getByText('original tex').waitFor()
  const live = await original.elementHandle()
  await original.locator('.wa-compose textarea').fill('暂存要求')
  await replay()
  await pointsTo('write-sample-start')
  await go('找到论文主文件','write-source-files')
  assert.equal(await live.evaluate(el=>!!el.closest('[inert]')),true)
  for (let i=0; i<6; i++) await navigate('下一步')
  await pointsTo('write-sample-input')
  await navigate('完成引导')
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
  await exited()
  assert.ok(await live.evaluate(el=>el.isConnected && !el.hidden && !el.closest('[inert]') && el.dataset.mode==='refine'))
  assert.equal(await original.locator('.wa-compose textarea').inputValue(),'暂存要求')
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('yy.write.active'))),'normal')
  assert.equal(await original.locator('.cm-content').textContent(),'original tex')
  assert.equal(posts.length,1)
  assert.deepEqual(unexpected,[])
})
