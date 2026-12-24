import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { isolatedHost, python } from './private-service.mjs'

function zip() {
  return execFileSync(python, ['-I', '-B', '-c', [
    'import io, sys, zipfile',
    'data = io.BytesIO()',
    'with zipfile.ZipFile(data, "w") as archive:',
    '    for name in ("compare", "figures", "unused"):',
    '        archive.writestr(name+"/SKILL.md", "---\\nname: "+name+"\\n---\\nReview "+name)',
    '    archive.writestr("compare/scripts/demo.py", "<img src=x onerror=alert(1)>")',
    'sys.stdout.buffer.write(data.getvalue())',
  ].join('\n')], { windowsHide: true })
}

test('隔离浏览器上传多技能 ZIP，预览后只下载勾选项，分别确认小记启停和删除', {
  skip: !existsSync(python) && '请先运行 npm run setup:skills', timeout: 45000,
}, async t => {
  const { origin } = await isolatedHost(t)
  const root = resolve(import.meta.dirname, '../../frontend/src')
  const [bundle] = await build({ configFile: false, publicDir: false, logLevel: 'silent',
    build: { write: false, lib: { entry: resolve(root, 'plugins/skills/library.ts'), name: 'Library', formats: ['iife'] } } })
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1250, height: 830 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(7500)
  const errors = []
  const reviews = [], changes = []
  const workspace = {id:'orca:'+'a'.repeat(64),name:'Demo',folder:'D:/Demo',available:true,provider:'agents'}
  page.on('pageerror', e => errors.push(e.message))
  page.on('dialog', d => { errors.push(d.message()); void d.dismiss() })
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) { errors.push(url.host); return route.abort() }
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><meta charset="utf-8"><body class="yy-shell"><main class="workspace"><section class="sk-board"></section></main>' })
    if (url.pathname==='/api/skills/agent/review') {
      reviews.push(route.request().postDataJSON())
      return route.fulfill({json:{text:'检查配套文件 <img src=x onerror=alert(1)>'}})
    }
    if (url.pathname==='/api/skills/library/orca') {
      if (route.request().method()==='GET') return route.fulfill({json:{items:[workspace]}})
      changes.push(route.request().postDataJSON())
      return route.fulfill({json:{ok:true}})
    }
    if (url.pathname.startsWith('/api/skills/library')) return route.continue()
    return route.abort()
  })
  await page.goto(origin)
  await page.addScriptTag({ content: bundle.output.find(chunk => chunk.isEntry).code })
  for (const chunk of bundle.output) if (chunk.fileName.endsWith('.css')) await page.addStyleTag({content:chunk.source})
  for (const file of ['shell/style.css', 'plugins/skills/style.css', 'plugins/skills/bulk.css']) {
    const path = resolve(root, file)
    if (existsSync(path)) await page.addStyleTag({ content: readFileSync(path, 'utf8') })
  }
  await page.evaluate(async () => {
    const pane = document.querySelector('.sk-board')
    async function render() {
      const data = await (await fetch('/api/skills/library')).json()
      pane.replaceChildren(Library.localList(pane, data, '', render))
    }
    await render()
  })
  const btn = name => page.getByRole('button', { name, exact: true })
  const check = name => page.getByRole('checkbox', { name, exact: true })
  const catalog = async () => (await (await fetch(origin + '/api/skills/library')).json()).items
  const dialog = page.getByRole('dialog')
  await btn('导入技能').click()
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: /拖入/ }).click()
  await (await chooser).setFiles({ name: 'multiple.zip', mimeType: 'application/zip', buffer: zip() })
  await check('选择 compare').waitFor()
  assert.equal(await btn('确认下载').isDisabled(), true)
  await page.getByRole('combobox', { name: '查看配套文件' }).selectOption('scripts/demo.py')
  await page.getByText('<img src=x onerror=alert(1)>', { exact: true }).waitFor()
  assert.equal(await dialog.locator('img').count(), 0)
  await btn('让小技审查').click()
  const review = page.getByRole('dialog',{name:'让小技审查',exact:true})
  await review.getByText(/已授予的工具权限/).waitFor()
  assert.equal(await check('scripts/demo.py').isChecked(),false)
  await page.keyboard.press('Escape')
  await review.waitFor({state:'hidden'})
  assert.equal(reviews.length,0)
  await btn('让小技审查').click()
  await check('scripts/demo.py').check()
  await btn('确认发送给小技').click()
  await review.getByText(/检查配套文件 <img/).waitFor()
  assert.equal(await review.locator('img').count(),0)
  assert.equal(reviews.length,1)
  assert.equal(reviews[0].confirm,true)
  const submitted = JSON.parse(reviews[0].content)
  assert.equal(submitted.name,'compare')
  assert.equal(submitted.excerpts[0].text,'<img src=x onerror=alert(1)>')
  assert.ok(!JSON.stringify(reviews).includes('figures'))
  await review.getByRole('button',{name:'关闭'}).click()
  await review.waitFor({state:'hidden'})
  assert.equal(await check('选择 compare').isChecked(),false)
  assert.deepEqual(await catalog(),[])
  await check('选择 compare').check()
  await dialog.getByRole('button', { name: /figures/ }).click()
  await check('选择 figures').check()
  assert.deepEqual(await catalog(), [])
  await btn('确认下载').click()
  await page.getByText(/已保存 2 项/).waitFor()
  await page.keyboard.press('Escape')
  await btn('删除 compare').waitFor()
  assert.deepEqual((await catalog()).map(i => i.name), ['compare', 'figures'])
  await btn('Orca 工作区').click()
  const orca = check('为 Orca 启用 compare')
  await page.getByRole('combobox',{name:'Orca 工作区与技能目录'}).selectOption(workspace.id)
  assert.equal(await orca.isChecked(),false)
  await orca.click()
  await dialog.getByText(/将技能写入.*agents.*compare/).waitFor()
  await btn('取消').click()
  assert.deepEqual(changes,[])
  await orca.click()
  await btn('确认启用').click()
  await dialog.getByText(/compare 已启用/).waitFor()
  assert.equal(await orca.isChecked(),true)
  assert.deepEqual(changes,[{name:'compare',version:(await catalog())[0].version,target:workspace.id,enabled:true}])
  await orca.click()
  await btn('确认关闭').click()
  await dialog.getByText(/compare 已关闭/).waitFor()
  assert.equal(await orca.isChecked(),false)
  await btn('完成').click()
  await dialog.waitFor({state:'hidden'})
  for (const bot of ['小译','小释','小技']) {
    const box = check('为'+bot+'启用 compare')
    assert.equal(await box.isChecked(),false)
    await box.click()
    await btn('为'+bot+'启用').click()
    await page.getByText(new RegExp('使用方.*'+bot)).waitFor()
    assert.equal(await box.isChecked(),true)
    assert.equal(await check('为小记启用 compare').isChecked(),false)
    await box.click()
    await btn('为'+bot+'关闭').click()
    await page.getByText(new RegExp('使用方.*'+bot)).waitFor({state:'hidden'})
  }
  const toggle = check('为小记启用 compare')
  await toggle.click()
  await btn('取消').click()
  assert.deepEqual((await catalog())[0].bindings, [])
  await toggle.click()
  await btn('为小记启用').click()
  await page.getByText(/使用方.*小记/).waitFor()
  assert.equal(await toggle.isChecked(), true)
  await btn('删除 compare').click()
  await dialog.getByText(/请先解除使用关系/).waitFor()
  assert.equal(await btn('删除').count(), 0)
  await btn('取消').click()
  await toggle.click()
  await btn('为小记关闭').click()
  await page.getByText(/使用方.*小记/).waitFor({ state: 'hidden' })
  await btn('删除 compare').click()
  assert.equal((await catalog()).length, 2)
  await btn('删除').click()
  await btn('删除 compare').waitFor({ state: 'hidden' })
  assert.deepEqual((await catalog()).map(i => i.name), ['figures'])
  await btn('导入技能').click()
  await page.locator('input[type=file]').setInputFiles({ name:'multiple.zip', mimeType:'application/zip', buffer:zip() })
  await btn('全选').click()
  await dialog.getByText(/已选 2 项 · 已下载 1 项/).waitFor()
  assert.equal(await check('选择 figures').isDisabled(), true)
  await btn('取消全选').click()
  assert.equal(await btn('确认下载').isDisabled(), true)
  assert.equal(await check('选择 compare').isChecked(), false)
  await btn('全选').click()
  assert.equal((await catalog()).length, 1)
  await btn('确认下载').click()
  await page.getByText(/已保存 2 项/).waitFor()
  await page.keyboard.press('Escape')
  const all = await catalog()
  assert.deepEqual(all.map(i=>i.name), ['compare','figures','unused'])
  assert.equal(all.some(i=>i.bindings.length),false)
  assert.deepEqual(errors, [])
})

test('仓库分选不预勾选代表技能，下载全部分批检查，预览和下载失败均可恢复', {timeout:45000}, async t => {
  const root = resolve(import.meta.dirname, '../../frontend/src')
  const [bundle] = await build({ configFile:false, publicDir:false, logLevel:'silent',
    build:{write:false,lib:{entry:resolve(root,'plugins/skills/importer.ts'),name:'Importer',formats:['iife']}} })
  const browser = await chromium.launch({executablePath:process.env.YY_TEST_CHROMIUM || undefined})
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:1250,height:830},serviceWorkers:'block'})
  page.setDefaultTimeout(6000)
  const entries = Array.from({length:22},(_,index)=>({
    name:'package-'+index,path:'skills/package-'+index+'/SKILL.md',files:['SKILL.md'],text:'Review '+index,
    warnings:index===2 ? ['请核对工具权限。'] : [],installed:index===1,version:String(index).padStart(64,'0'),
  }))
  const batches = [], installs = [], errors = [], sources = []
  let injectFault = true
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*', route=>{
    const url = new URL(route.request().url())
    if (url.pathname === '/') return route.fulfill({contentType:'text/html; charset=utf-8',
      body:'<!doctype html><body class="yy-shell"><main class="sk-layout"><section class="sk-board"></section></main>'})
    const key = url.pathname.split('/').at(-1)
    const params = route.request().postDataJSON()
    if (key==='github') {
      sources.push(params)
      return route.fulfill({json:{token:'preview',items:entries.map(({name,path})=>({name,path}))}})
    }
    if (key==='preview') return route.fulfill({json:entries.find(e=>e.path===params.path)})
    if (key==='previews') {
      batches.push(params.paths.length)
      const group = entries.filter(e=>params.paths.includes(e.path))
      return route.fulfill({json:{items:group.filter(e=>e!==entries[21]),
        errors:group.includes(entries[21])?[{path:entries[21].path,detail:'内容超出上限。'}]:[]}})
    }
    if (key==='install') {
      installs.push(params)
      if (injectFault && params.path===entries[2].path) {
        injectFault = false
        return route.fulfill({status:502,json:{detail:'无法连接，请重试。'}})
      }
    } else if (key!=='cancel') errors.push(url.pathname)
    return route.fulfill({json:{ok:true}})
  })
  await page.goto('http://yy.test/')
  await page.addScriptTag({content:bundle.output.find(chunk=>chunk.isEntry).code})
  for (const file of ['shell/style.css', 'plugins/skills/style.css', 'plugins/skills/bulk.css']) {
    await page.addStyleTag({content:readFileSync(resolve(root,file),'utf8')})
  }
  const open = opts=>page.evaluate(options=>Importer.importer(document.querySelector('.sk-board'),()=>{},
    {skill:{id:'a'.repeat(32),commit:'b'.repeat(40),name:'package-2',repo:'example/research',
      branch:'main',path:'skills/package-2/SKILL.md'},...options}),opts)
  const btn = name=>page.getByRole('button',{name,exact:true})
  const check = index=>page.getByRole('checkbox',{name:'选择 package-'+index,exact:true})
  const dialog = page.getByRole('dialog')
  await open({group:true})
  await dialog.getByText('Review 0',{exact:true}).waitFor()
  assert.equal(await dialog.locator('input:checked').count(),0)
  await dialog.getByRole('searchbox').fill('package-21')
  assert.equal(await dialog.getByRole('checkbox').count(),1)
  await btn('全选匹配项').click()
  await dialog.getByText(/已选 1 项/).waitFor()
  assert.equal(await check(21).isChecked(),true)
  assert.equal(await dialog.locator('input:checked').count(),1)
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  await open({})
  await dialog.getByText('Review 2',{exact:true}).waitFor()
  assert.equal(await check(2).isChecked(),true)
  assert.equal(await dialog.locator('input:checked').count(),1)
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  await open({group:true,all:true})
  await btn('跳过失败项').waitFor()
  assert.deepEqual(sources,Array(3).fill({url:'https://github.com/example/research',branch:'main',
    commit:'b'.repeat(40),catalogId:'a'.repeat(32)}))
  assert.deepEqual(batches,[20,2])
  assert.equal(await btn('确认下载').isDisabled(),true)
  assert.equal(await check(1).isDisabled(),true)
  assert.deepEqual(installs,[])
  await btn('查看失败项').click()
  await dialog.getByText('内容超出上限。').waitFor()
  await dialog.getByText(/项有风险提示/).click()
  await dialog.getByText(/1 项 · 请核对工具权限/).waitFor()
  for (const width of [320,768,1250]) {
    await page.setViewportSize({width,height:830})
    assert.equal(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth && d.getBoundingClientRect().width<=innerWidth),true)
  }
  await btn('跳过失败项').click()
  await btn('确认下载').click()
  await dialog.getByText(/已完成 1 项/).waitFor()
  assert.equal(await check(0).isDisabled(),true)
  await btn('确认下载').click()
  await page.getByText(/已保存 20 项/).waitFor()
  assert.deepEqual(installs.map(item=>item.path),[entries[0],entries[2],...entries.slice(2,21)].map(entry=>entry.path))
  assert.equal(installs.every(item=>item.version===entries.find(e=>e.path===item.path).version),true)
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  await open({skill:undefined,repo:'example/research'})
  await dialog.getByText('Review 0',{exact:true}).waitFor()
  assert.deepEqual(sources.at(-1),{url:'https://github.com/example/research',branch:''})
  assert.deepEqual(errors,[])
})
