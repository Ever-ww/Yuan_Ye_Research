import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { isolatedHost, python } from './private-service.mjs'

test('Skills 实际目录、详情安全渲染、流式选段和全文缓存，返回保留查询，窄屏可读', {
  timeout: 90000, skip: !existsSync(python) && '请先运行 npm run setup:skills',
}, async t => {
  const { origin } = await isolatedHost(t)
  const { output } = await build({root:resolve(import.meta.dirname,'../../frontend'),publicDir:false,
    configFile:false,logLevel:'silent',build:{write:false,minify:false}})
  const assets = new Map(output.map(item=>['/'+item.fileName,item]))
  const browser = await chromium.launch({executablePath:process.env.YY_TEST_CHROMIUM || undefined})
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:1440,height:900},serviceWorkers:'block'})
  await returningUser(page)
  const errors = [], requests = []
  page.setDefaultTimeout(12000)
  page.on('pageerror',e=>errors.push(e.message))
  const skill = (await (await fetch(origin+'/api/skills/catalog?q=tikz&grouped=true&sort=relevance')).json()).items[0]
  assert.ok(skill)
  const members = ['review','citation'].map(name=>({name,path:name+'/SKILL.md',id:'member-'+name,
    category:'论文写作',description:'Research '+name}))
  const group = {...skill,...members[0],scope:'full',license:'MIT',licenseStatus:'identified',licensePath:'LICENSE',repo:'example/research-kit',stars:61260,forks:12567,skillCount:2,
    paths:members.map(s=>s.path),repoDescription:'All research tools',commit:'a'.repeat(40)}
  const solo = {...group,scope:'research',skillCount:1,forks:999,id:'solo-paper',name:'Paper helper',repo:'Imbad0202/academic-research-skills',
    license:'CC-BY-NC-4.0',licensePath:'LICENSE.md',
    path:'tools/paper/SKILL.md',paths:['tools/paper/SKILL.md'],commit:'c'.repeat(40)}
  const soloRequests = []
  let soloMode = 'ready', releaseSolo, memberReads = 0, listings = 0, fileReads = 0
  const delayedSolo = new Promise(resolve=>{releaseSolo=resolve})
  const preview = path=>({...members.find(m=>m.path===path),files:['SKILL.md'],text:'Inspect '+path,
    origin:'https://github.com/'+group.repo,commit:group.commit,licenseStatus:'identified',
    license:'CC-BY-NC-ND-4.0',licensePath:'citation/条款 #1.md',
    version:'b'.repeat(64),warnings:[]})
  const installs = []
  let releaseReadme
  const offline = new Promise(resolve=>{releaseReadme=resolve})
  let revision = 1
  await page.route('**/*',async route=>{
    const req=route.request(), url=new URL(req.url()), path=url.pathname
    if (url.origin!==origin) {errors.push(url.host);return route.abort()}
    const json = data=>route.fulfill({json:data})
    const mode = url.searchParams.get('preview')
    if (path==='/api/skills/catalog' && url.searchParams.get('q')==='license-fixture') {
      const rights = [
        {license:'CC BY-NC-SA 4.0'}, {license:'CC-BY-ND-4.0'}, {license:'MIT-0'},
        {license:'MIT OR CC-BY-NC-4.0'}, {license:'',licenseStatus:'review',licensePath:'LICENSE'},
        {license:'',licenseStatus:'unknown',licensePath:''}, {license:'MIT',licenseStatus:'review',licensePath:''},
        {license:'NOASSERTION',licenseStatus:'review',licensePath:'../LICENSE'},
      ]
      const items = rights.map((entry,i)=>({...solo,...entry,id:'lic'+i,repo:'example/lic'+i}))
      return json({items,total:items.length,page:1,size:12})
    }
    if (path==='/api/skills/catalog' && url.searchParams.get('q')==='solo-fixture')
      return json({items:[solo],total:1,page:1,size:12})
    if (path==='/api/skills/catalog/'+solo.id) {
      soloRequests.push(mode)
      if (mode==='skill') return json({...solo,filesDeferred:true,files:['SKILL.md'],text:'Paper instructions'})
      if (url.searchParams.get('grouped')!=='true') errors.push('missing grouped readme')
      if (soloMode==='delay') await delayedSolo
      return json({...solo,readme:soloMode==='missing'?'':'# Paper overview',readmePath:'README.md',
        skillDeferred:true,files:[],text:''})
    }
    if (path==='/api/skills/catalog/'+solo.id+'/files') {
      if (url.searchParams.get('commit')!==solo.commit) errors.push('missing solo commit')
      soloRequests.push('files')
      return json({files:['SKILL.md'],commit:solo.commit})
    }
    if (path==='/api/skills/catalog' && url.searchParams.get('q')==='group-fixture') {
      if (url.searchParams.get('grouped')!=='true') errors.push('expected repository view')
      return json({items:[group,{...skill,stars:999}],total:2,page:1,size:12})
    }
    if (path==='/api/skills/catalog/'+group.id+'/members') {
      if (url.searchParams.has('q')) return json({commit:group.commit,
        matches:url.searchParams.get('q')==='参考文献' ? ['member-citation'] : []})
      return json({commit:group.commit,skills:members})
    }
    if (path==='/api/skills/catalog/'+group.id && url.searchParams.has('grouped')) {
      if (mode!=='readme') errors.push('group should only request README')
      await offline
      return json({...group,readme:'# Entire collection',readmePath:'README.md',skills:members,text:'',files:[]})
    }
    if (path==='/api/skills/catalog/member-citation') {
      if (mode!=='skill') errors.push('member should only request SKILL.md')
      memberReads++
      return json({...group,...members[1],filesDeferred:true,files:['SKILL.md'],text:'Citation source'})
    }
    if (path==='/api/skills/catalog/member-citation/files') {
      if (url.searchParams.get('commit')!==group.commit) errors.push('unversioned listing')
      if (++listings===1) return route.fulfill({status:504,json:{detail:'清单读取超时'}})
      return json({commit:listings===2 ? solo.commit : group.commit,files:['SKILL.md','examples/check.py']})
    }
    if (path==='/api/skills/catalog/member-citation/file') {
      if (url.searchParams.get('commit')!==group.commit || url.searchParams.get('path')!=='examples/check.py')
        errors.push('wrong attachment or version')
      if (++fileReads===1) return route.fulfill({status:504,json:{detail:'配套文件读取超时'}})
      return json({text:'Citation example',binary:false,size:16})
    }
    if (path==='/api/skills/library/github') {
      if (req.postDataJSON().commit!==group.commit) errors.push('missing commit')
      return json({token:'preview-ticket',items:members})
    }
    if (path==='/api/skills/library/preview') return json(preview(req.postDataJSON().path))
    if (path==='/api/skills/library/previews') return json({items:req.postDataJSON().paths.map(preview),errors:[]})
    if (path==='/api/skills/library/cancel') return json({ok:true})
    if (path==='/api/skills/library/install') { installs.push(req.postDataJSON().path); return json({ok:true}) }
    if (path==='/api/skills/library' && installs.length>=3) return json({directory:'test-library',
      items:members.map((member,i)=>({...preview(member.path),origin:'https://github.com/'+group.repo,
        version:String(i+1).repeat(64),consumers:[],noteEnabled:false}))})
    if (path==='/api/skills/catalog' && url.searchParams.get('q')==='search-not-for-translation') {
      return json({items:[{...skill,scope:'full',repoDescription:'Draw editable figures.'},
        {...skill,scope:'full',repo:'example/second',repoDescription:'已是中文。'}],total:2,size:12,page:1})
    }
    if (path==='/api/skills/catalog/'+skill.id) return json({...skill,readmePath:'docs/README.md',
      text:'name: test',files:['SKILL.md'],readme:[
        '# Overview','', 'Create figures with TikZ.','',
        '[More](guide.md) [unsafe](javascript:alert%281%29) ![tracker](https://example.com/tracker)',
        '', '<script>alert(2)</script>','', '## Example '+revision,'',
        '| Model | Value |','|--|--|','| Base | 3 |','', '$E=mc^2$', '',
        '~~~python','print("HIDDEN_CODE")','~~~'].join('\n')})
    if (['/api/skills/settings','/api/skills/library','/api/skills/sync','/api/skills/catalog'].includes(path) && req.method()==='GET') return route.continue()
    if (path==='/api/read/xiaoshi') return json({state:'missing',hint:''})
    if (path==='/api/read/providers') return json([{name:'测试引擎',id:'test',kind:'llm',configured:true,revision:'rev',models:['demo']}])
    if (path==='/api/read/translate') {
      const body=req.postDataJSON()
      requests.push(body)
      return route.fulfill({contentType:'application/x-ndjson',body:JSON.stringify({delta:'译'})+'\n'+JSON.stringify({text:'译文 '+body.text})+'\n'})
    }
    const asset = assets.get(path==='/'?'/index.html':path)
    if (asset) return route.fulfill({contentType:({html:'text/html',css:'text/css',js:'text/javascript',svg:'image/svg+xml',png:'image/png'})[path==='/'?'html':path.split('.').pop()]||'application/octet-stream',
      body:asset.type==='chunk'?asset.code:Buffer.from(asset.source)})
    errors.push(req.method()+' '+path)
    return route.abort()
  })
  const button = name=>page.getByRole('button',{name,exact:true})
  await page.goto(origin+'/?plugin=skills')
  await page.locator('.sk-card').first().waitFor()
  const displayed = await page.locator('.sk-card .sk-repo').allTextContents()
  assert.equal(new Set(displayed).size,displayed.length,'one result per repository')
  const shot=async name=>{if(process.env.YY_SKILLS_SHOTS) await page.screenshot({path:resolve('.cache','skills-'+name+'.png')})}
  await shot('home')
  for (const w of [320,768,1024,1440]) {
    await page.setViewportSize({width:w,height:860})
    assert.ok(await page.locator('.sk-scroll').evaluate(e=>e.scrollWidth<=e.clientWidth+1),'width '+w)
  }
  const q = page.getByRole('searchbox')
  const order = page.getByRole('combobox',{name:'排序',exact:true})
  assert.equal(await order.inputValue(),'research')
  await order.selectOption('stars')
  await q.fill('参考文献')
  await page.locator('.sk-card .sk-match').filter({hasText:/citation|bibtex|bibliograph|zotero/i}).first().waitFor()
  assert.equal(await order.inputValue(),'relevance')
  await q.clear()
  await page.locator('.sk-packages h2').filter({hasText:'全部技能包'}).waitFor()
  assert.equal(await order.inputValue(),'stars')
  const reader = page.locator('.sk-card').filter({has:page.getByRole('link',{name:skill.repo,exact:true})})
    .first().getByRole('button',{name:'README',exact:true})
  await q.fill('TikZ')
  await page.locator('.sk-results h2').filter({hasText:'匹配的技能包'}).waitFor()
  await reader.click()
  await page.locator('.sk-md table').waitFor()
  await shot('article')
  assert.equal(await page.locator('.sk-md a[href^="javascript"], .sk-md script,.sk-md img').count(),0)
  assert.equal(await page.getByRole('link',{name:'More'}).getAttribute('href'),
    'https://github.com/'+skill.repo+'/blob/'+skill.commit+'/docs/guide.md')
  await page.locator('.sk-md p').first().evaluate(e=>{
    const r=document.createRange()
    r.selectNodeContents(e)
    window.getSelection().removeAllRanges()
    window.getSelection().addRange(r)
    e.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}))
  })
  await button('翻译').click()
  await button('允许并翻译').waitFor()
  assert.equal(requests.length,0)
  await button('允许并翻译').click()
  await page.locator('.sk-result').getByText('译文 Create figures with TikZ.').waitFor()
  await button('关闭翻译').click()
  async function full() {
    await button('全文翻译').click()
    await button('允许并翻译').click()
    await page.getByText('翻译完成',{exact:true}).waitFor()
  }
  await full()
  const count = requests.length
  assert.ok(count>=5)
  assert.ok(requests.every(r=>!r.text.includes('HIDDEN_CODE') && !r.text.includes('mc^2')))
  await page.getByRole('combobox',{name:'阅读模式'}).selectOption('both')
  await page.locator('.sk-original').first().waitFor()
  await page.locator('.sk-translated').first().waitFor()
  await button('科研 Skill 广场').click()
  assert.equal(await q.inputValue(),'TikZ')
  await reader.click()
  await full()
  assert.equal(requests.length,count,'cached document')
  await button('科研 Skill 广场').click()
  revision++
  await reader.click()
  await full()
  assert.ok(requests.length>count,'new version')
  await button('科研 Skill 广场').click()
  const before = requests.length
  await q.fill('search-not-for-translation')
  await button('翻译本页简介').click()
  await button('允许并翻译').waitFor()
  assert.equal(requests.length,before)
  await button('允许并翻译').click()
  await page.locator('.sk-summary').getByText('译文 Draw editable figures.').waitFor()
  assert.deepEqual(requests.slice(before).map(({text,target})=>[text,target]),[['Draw editable figures.','zh']])
  await page.getByRole('combobox',{name:'阅读模式'}).selectOption('original')
  await page.locator('.sk-summary .sk-original').first().waitFor()
  await q.fill('license-fixture')
  const licenseCards = page.locator('.sk-card .yy-skill-rights')
  await licenseCards.filter({hasText:'CC-BY-NC-SA-4.0'}).first().waitFor()
  assert.equal(await licenseCards.count(),8)
  const captions = await licenseCards.locator('summary').allTextContents()
  assert.match(captions[0], /非商用.*相同方式共享/)
  assert.match(captions[1], /不得分享改编版/)
  assert.match(await licenseCards.nth(2).textContent(), /不要求保留署名/)
  assert.match(captions[3], /组合许可待核对/)
  assert.match(captions[4], /许可文件待核对/)
  assert.match(captions[5], /许可待核对/)
  assert.match(captions[6], /仓库声明待核实/)
  for (const i of [3,4,5,6,7]) assert.doesNotMatch(await licenseCards.nth(i).textContent(), /可商用|许可证未注明/)
  assert.equal(await licenseCards.nth(7).locator('a[href*="/blob/"]').count(),0)
  await q.fill('solo-fixture')
  const soloRights = page.locator('.sk-card .yy-skill-rights').filter({hasText:'CC-BY-NC-4.0'})
  await soloRights.locator('summary').filter({hasText:'仅限非商用'}).click()
  assert.match(await soloRights.innerText(), /非商业性的个人科研.*商用需另获授权.*可修改并分享改编版/)
  assert.equal(await soloRights.getByText('查看许可文件').getAttribute('href'),
    'https://github.com/'+solo.repo+'/blob/'+solo.commit+'/LICENSE.md')
  assert.equal(await soloRights.getByText('许可原文').getAttribute('href'),
    'https://creativecommons.org/licenses/by-nc/4.0/legalcode.zh-hans')
  assert.deepEqual(soloRequests,[],'expanding license terms must not open the detail view')
  await button(solo.name).click()
  await page.getByText('Paper overview',{exact:true}).first().waitFor()
  assert.match(await page.locator('.sk-detail-head').innerText(), /999 Fork/)
  assert.match(await page.locator('.sk-detail-head .yy-skill-rights summary').innerText(), /CC-BY-NC-4.0.*非商用/)
  assert.deepEqual(soloRequests,['readme'])
  await button('SKILL.md').click()
  await page.getByText('Paper instructions').waitFor()
  assert.deepEqual(soloRequests,['readme','skill'])
  await button('查看配套文件').click()
  await page.getByText('此技能没有配套文件。').waitFor()
  assert.ok(await page.getByText('Paper instructions').isVisible())
  await button('科研 Skill 广场').click()
  soloMode = 'delay'
  await button(solo.name).click()
  await button('SKILL.md').click()
  await page.getByText('Paper instructions').waitFor()
  releaseSolo()
  await page.locator('.sk-md h1').waitFor({state:'attached'})
  assert.ok(await page.getByText('Paper instructions').isVisible())
  await button('README.md').click()
  await button('SKILL.md').click()
  await page.getByText('Paper instructions').waitFor()
  await button('科研 Skill 广场').click()
  soloMode = 'missing'
  await button(solo.name).click()
  await page.getByText('Paper instructions').waitFor()
  assert.deepEqual(soloRequests,['readme','skill','files','readme','skill','readme','skill'])
  await button('科研 Skill 广场').click()
  await q.fill('group-fixture')
  const pack = page.locator('.sk-card').filter({has:button('research-kit')})
  await pack.getByText('All research tools').waitFor()
  assert.deepEqual(await page.locator('.sk-rating').allTextContents(),['61.3k','999'])
  await pack.getByText('2 项技能').waitFor()
  await button('research-kit').click()
  const rights = page.locator('.sk-detail-head .yy-skill-rights')
  await rights.locator('summary').filter({hasText:'MIT · 使用条件'}).click()
  assert.match(await rights.innerText(), /保留版权和许可全文/)
  assert.equal(await rights.getByText('许可原文').getAttribute('href'), 'https://spdx.org/licenses/MIT.html')
  assert.match(await rights.getByText('申请移除索引').getAttribute('href'), /Yuan_Ye_Research_Skills\/issues\/new/)
  await rights.locator('summary').click()
  await button('技能清单 · 2').click()
  await button('citation').waitFor()
  const inner = page.getByRole('searchbox',{name:'在技能包内搜索名称或路径'})
  await inner.fill('参考文献')
  await button('citation').waitFor()
  assert.equal(await button('review').isVisible(),false)
  await inner.clear()
  await button('review').waitFor()
  await inner.fill('cit')
  assert.equal(await button('review').isVisible(),false)
  await button('citation').click()
  await page.getByText('Citation source').waitFor()
  releaseReadme()
  await page.locator('.sk-md').getByText('Entire collection').waitFor({state:'attached'})
  assert.match(await page.locator('.sk-detail-head').innerText(), /☆ 61\.3k · 12\.6k Fork/)
  assert.equal(await page.getByText('Citation source').isVisible(),true,'loading README must not discard the selection')
  await shot('members')
  await button('citation').click()
  await button('citation').click()
  assert.equal(memberReads,1)
  assert.equal(listings,0)
  await button('查看配套文件').click()
  await page.getByText('清单读取超时').waitFor()
  assert.ok(await page.getByText('Citation source').isVisible())
  await button('重试').click()
  await page.getByText(/目录版本已更新/).waitFor()
  assert.equal(await page.getByRole('combobox',{name:'查看配套文件'}).count(),0)
  await button('重试').click()
  await page.getByRole('combobox',{name:'查看配套文件'}).selectOption('examples/check.py')
  await page.getByText('配套文件读取超时').waitFor()
  assert.ok(await page.getByText('Citation source').isVisible())
  await button('重试').click()
  await page.getByText('Citation example').waitFor()
  assert.deepEqual([memberReads,listings,fileReads],[1,3,2])
  await button('下载 citation').click()
  const dialog = page.getByRole('dialog',{name:'导入技能'})
  const selected = () => dialog.locator('input:checked').count()
  await dialog.getByText('Inspect citation/SKILL.md').waitFor()
  const selectedRights = dialog.locator('.sk-preview .yy-skill-rights')
  await selectedRights.locator('summary').filter({hasText:/CC-BY-NC-ND-4.0.*非商用.*不得分享改编版/}).click()
  assert.equal(await selectedRights.getByText('查看许可文件').getAttribute('href'),
    'https://github.com/'+group.repo+'/blob/'+group.commit+'/citation/'+encodeURIComponent('条款 #1.md'))
  assert.equal(await selected(),1)
  await button('确认下载').click()
  await dialog.getByText(/已保存 1 项/).waitFor()
  assert.deepEqual(installs,['citation/SKILL.md'])
  await page.keyboard.press('Escape')
  await button('README.md').click()
  await page.locator('.sk-md').getByText('Entire collection').waitFor()
  await button('选择下载').click()
  await dialog.getByText('Inspect review/SKILL.md').waitFor()
  assert.equal(await selected(),0)
  await page.keyboard.press('Escape')
  await button('下载全部').click()
  await dialog.getByText(/已选 2 项/).waitFor()
  assert.equal(await selected(),2)
  assert.equal(installs.length,1,'bulk preview alone must not install')
  await shot('bulk')
  await button('确认下载').click()
  await dialog.getByText(/已保存 2 项/).waitFor()
  assert.deepEqual(installs.slice(1),group.paths)
  await page.keyboard.press('Escape')
  await button('科研 Skill 广场').click()
  await pack.getByText('已下载 2').waitFor()
  await button('已下载').click()
  const installed = page.locator('.sk-installed-pack')
  await installed.locator('summary').filter({hasText:'example/research-kit'}).click()
  await installed.getByText('citation',{exact:true}).waitFor()
  assert.equal(await installed.locator('.sk-installed-item').count(),2)
  assert.deepEqual(errors,[])
})
