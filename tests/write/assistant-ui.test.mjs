import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'

async function checkRefineOptions(page, choice) {
  const project = page.locator('.ww-project')
  const mode = value => project.evaluate((node,v)=>node.dataset.mode = v,value)
  const config = page.getByRole('button',{name:/^选择写作配置/})
  const menu = name => page.getByRole('menu',{name,exact:true})
  const item = (level,name) => menu(level).getByRole('menuitemradio',{name,exact:true})
  const saved = () => page.evaluate(()=>JSON.parse(localStorage.getItem('yy.write.writer-options.test')))
  assert.equal(await config.count(),0)
  await project.evaluate(node=>{
    node.style.width = '1200px'
    node.style.setProperty('--left','64%')
  })
  await mode('refine')
  await config.waitFor()
  assert.equal(await page.locator('.wa-compose').getByRole('combobox').count(),0)
  assert.ok(await page.locator('.wa-compose').evaluate(node =>
    node.querySelector('textarea').clientWidth > node.clientWidth * .6))

  // Hovering a different branch previews it, without changing future requests.
  const previous = await saved()
  await config.click()
  await item('Harness','Codex').hover()
  await item('模型','Other').hover()
  await item('思考强度','Low').waitFor()
  assert.equal(await item('思考强度','High').count(),0)
  await page.getByRole('textbox',{name:'输入写作要求'}).click()
  await menu('Harness').waitFor({state:'hidden'})
  assert.deepEqual(await saved(),previous)

  await config.press('Enter')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  assert.ok(await item('思考强度','Low').evaluate(row=>row === document.activeElement))
  await page.keyboard.press('ArrowLeft')
  assert.ok(await item('模型','GPT-6.3-Astra').evaluate(row=>row === document.activeElement))
  await page.keyboard.press('Escape')
  await menu('Harness').waitFor({state:'hidden'})
  assert.ok(await config.evaluate(row=>row === document.activeElement))
  assert.deepEqual(await saved(),previous)

  await config.click()
  await item('Harness','Codex').hover()
  await item('模型','GPT-6.3-Astra').hover()
  assert.equal(await item('思考强度','Low').getAttribute('aria-checked'),'true')
  if (process.env.YY_TEST_SHOTS) await page.screenshot({path:'.cache/wa-refine-menu.png'})
  await item('思考强度','High').click()
  await menu('Harness').waitFor({state:'hidden'})
  await mode('draft')
  assert.equal(await choice('思考强度').inputValue(),'high')
  await mode('refine')

  // A model with no selectable effort is itself the last level.
  await config.click()
  await item('Harness','Copilot').click()
  await item('模型','Second').click()
  await menu('Harness').waitFor({state:'hidden'})
  await mode('draft')
  assert.equal(await choice('Harness').inputValue(),'copilot')
  assert.equal(await choice('模型').inputValue(),'second')
  assert.ok(await choice('思考强度').isDisabled())
  await mode('refine')
  await config.click()
  await item('Harness','Gemini').click()
  await menu('Harness').waitFor({state:'hidden'})
  assert.deepEqual(await saved(),{botId:'editor',agent:'gemini'})
  await config.click()
  await item('Harness','Copilot').click()
  await item('模型','Second').click()
}

// Bundle the controls in memory. No listening socket, real PDF,
// local user data, external service, token or Orca account is involved.
const buildThread = 'b'.repeat(32)
async function assistantFixture(t, ready = false, { routeProjects, buildFeedback = false, settings = false } = {}) {
  const input = resolve('frontend/src/plugins/write/fixture.ts').replaceAll('\\','/')
  const bundle = await build({
    configFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'assistant-fixture',
      resolveId(id) { if (id.replaceAll('\\','/') === input) return input },
      load(id) {
        if (id === input) return [
          "import '../../shell/style.css'",
          "import './write.css'",
          "export { createAssistant } from './assistant'",
          "export { translate } from './translate'",
          settings ? "export { mount as mountSettings } from './settings'" : "",
        ].join('\n')
      },
    }],
    build: { write: false, minify: false, lib: { entry: input, name: 'Controls', formats: ['iife'] } },
  })
  const assets = (Array.isArray(bundle) ? bundle[0] : bundle).output
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(async () => browser.close())
  const page = await browser.newPage({ viewport: { width: 1200, height: 840 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(6000)
  const errors = [], messages = [], translations = [], creations = [], replies = []
  const held = new Map()
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', async route => {
    const req = route.request()
    const { pathname } = new URL(req.url())
    const json = data => route.fulfill({ json: data })
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body:
      '<!doctype html><meta charset="utf-8"><div class="yy-shell"><div class="ww ww-root"><div class="ww-project" data-mode="draft" style="width:490px;"><div class="ww-grid"><div class="ww-assistant"></div></div></div></div></div>' })
    if (pathname === '/api/write/assistant') return json({
      bots: ready || creations.length ? [{ id: 'editor', name: '小编', model: 'demo', agent:'codex' },
        { id: 'ignored', name: '小译', model: 'demo', agent:'codex' }] : [],
      agents: [{id:'codex', models:[
        {id:'demo',label:'GPT-6.3-Astra',efforts:[{id:'high',label:'High'},{id:'low',label:'Low'}]},
        {id:'other',label:'Other',efforts:[{id:'low',label:'Low'}]},
      ]},{id:'copilot',models:[{id:'second',label:'Second',efforts:[]}]},{id:'gemini',models:[]}],
      connected: false, hint: '', purpose:'论文写作',
      reason: ready || creations.length ? '' : 'missing',
    })
    if (pathname === '/api/write/assistant/options') return json({
      defaultAgent: 'codex', agents:[{id:'codex',models:[],permissions:['ask']}], pendingDisconnect:false,
    })
    if (pathname === '/api/write/assistant/create') {
      creations.push(req.postDataJSON())
      return json({state:'created',pendingDisconnect:false})
    }
    if (pathname.endsWith('/conversations') && req.method() === 'GET') {
      if (new URL(req.url()).searchParams.get('botId') !== 'editor') errors.push('缺少项目对话所属小编')
      return json(buildFeedback ? [{id:buildThread,title:'修复论文'}] : [{id:'default',title:'新对话'}])
    }
    if (pathname.endsWith('/assistant/previous') && req.method() === 'GET') return json({available:false})
    if (pathname.endsWith('/messages')) {
      const query = new URL(req.url()).searchParams
      if (query.get('botId') !== 'editor' || !query.get('conversationId')) errors.push('缺少小编或项目对话标识')
      return json([])
    }
    if (pathname === '/api/write/projects/test/assistant') {
      const message = req.postDataJSON()
      messages.push(message)
      const reply = await (replies.length ? replies.shift() : held.get(message.instruction))
      const revision = 'v' + (Number(message.revision.slice(1)) + 1)
      const body = [{ delta: '测试' }, reply ?? { done:true, text: '测试回复', files: ['main.tex'],
        revision, counts:{added:5,removed:2} }]
      return route.fulfill({ contentType: 'application/x-ndjson', body: body.map(v => JSON.stringify(v)).join('\n')+'\n' })
    }
    if (pathname === '/api/read/providers') return json([
      { id:'thirdparty', name:'示例服务', local:false, kind:'llm', revision:'v3', models:['one','two'], configured:true },
      { id:'offline', name:'未配置', kind:'engine', models:[], configured:false },
    ])
    if (pathname === '/api/read/translate') {
      translations.push(req.postDataJSON())
      return json({text:'仅此一次译文'})
    }
    errors.push(pathname)
    return route.abort()
  })
  if (routeProjects) await page.route('**/api/write/projects/**', routeProjects)
  await page.goto('http://127.0.0.1/')
  await page.addStyleTag({ content: assets.find(a=>a.fileName.endsWith('.css')).source })
  await page.addScriptTag({ content: assets.find(a=>a.type==='chunk').code })
  await page.evaluate(buildFeedback => {
    const root = document.querySelector('.ww-project')
    const editor = root.querySelector('.ww-assistant')
    window.changes = []
    window.projectActions = []
    window.enabled = ['plot']
    localStorage.setItem('yy.write.writer.test', JSON.stringify('ignored'))
    window.openProject = id => {
      window.component?.destroy()
      const project = {id, main:'main.tex', revision:'v1'}
      const hooks = {
        project:()=>project,mode:()=>root.dataset.mode,path:()=>project.main,flush:async()=>{},lock:()=>{},
        applied: async (files,before)=>{ window.changes.push([files,before]); project.revision = 'v'+(window.changes.length+1) },
        engine:()=> 'xelatex', history:(...args)=>window.diff=args,undo:async(...args)=>{window.undo=args},
        skills:async()=>window.enabled,
        showSkills:async()=>{window.projectActions.push('skills')},
        compile:async()=>{window.projectActions.push('compile')},
        showBuild:(...args)=>{window.shownBuild=args},
      }
      if (buildFeedback) {
        window.builds = []
        hooks.build = async revision => {
          window.builds.push(revision)
          throw Error('不应由 YY 触发编译')
        }
        hooks.applied = async (files,undoBase,revision) => {
          window.changes.push([files,undoBase,revision])
          project.revision = revision
        }
      }
      window.component = Controls.createAssistant(editor,hooks)
    }
    window.openProject('test')
    window.translation = () => Controls.translate(root,'Example private text',new DOMRect(150,200,60,20))
  }, buildFeedback)
  const btn = name => page.getByRole('button',{name,exact:true})
  return {page,btn,errors,messages,translations,creations,held,replies}
}

async function composerFixture(t) {
  const suite = await assistantFixture(t, true, { buildFeedback: true })
  const { page } = suite
  const project = page.locator('.ww-project')
  const input = page.getByRole('textbox', { name: '输入写作要求' })
  await page.locator('.wa-intro strong').waitFor()
  await project.evaluate(el => {
    el.style.width = '1150px'
    el.style.setProperty('--left', '48%')
  })
  const mode = name => project.evaluate((el, name) => el.dataset.mode = name, name)
  return { ...suite, input, mode }
}

test('小编初稿可单独发送图片，微调排队改写保留附件、禁止 Steer，草稿不会混入任务', { timeout: 35000 }, async t => {
  const { page, btn, errors, messages, held, input, mode } = await composerFixture(t)
  const compose = page.locator('.wa-compose')
  const attach = async (name, color) => {
    const data = await page.evaluate(color => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 8
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 8, 8)
      return canvas.toDataURL().split(',')[1]
    }, color)
    const chooser = page.waitForEvent('filechooser')
    await btn('添加图片').click()
    await (await chooser).setFiles({ name, mimeType: 'image/png', buffer: Buffer.from(data, 'base64') })
    await compose.getByRole('button', { name: '预览图片 ' + name }).waitFor()
    return { name, mimeType: 'image/png', data }
  }
  const prompt = '请分析这些图片。'
  const gate = Promise.withResolvers()
  t.after(() => gate.resolve())
  held.set('检查论文正文', gate.promise)
  assert.ok(await btn('发送写作要求').isDisabled())
  const first = await attach('论文截图.png', 'red')
  assert.equal(await input.inputValue(), '')
  const request = page.waitForRequest('**/api/write/projects/test/assistant')
  await btn('发送写作要求').click()
  const body = (await request).postDataJSON()
  assert.equal(body.instruction, prompt)
  assert.equal(body.mode, 'draft')
  assert.deepEqual(body.images, [first])
  assert.equal(await compose.getByRole('button', { name: /移除图片/ }).count(), 0)
  await page.waitForFunction(() => window.changes.length === 1 && !window.component.busy())
  await page.getByRole('log').getByRole('button', { name: '预览图片 ' + first.name }).waitFor()

  // Only a text turn can accept Steer. Put both kinds of items behind one.
  await input.fill('检查论文正文')
  await input.press('Enter')
  await btn('停止生成').waitFor()
  await mode('refine')
  const second = await attach('实验结果.png', 'blue')
  await input.fill('校对图例')
  await input.press('Enter')
  const queued = page.locator('.wa-queue-item')
  await queued.filter({ hasText: '校对图例' }).waitFor()
  assert.ok(await btn('Steer').isDisabled())
  assert.equal(await input.inputValue(), '')
  assert.equal(await compose.getByRole('button', { name: /移除图片/ }).count(), 0)
  await btn('编辑要求').click()
  await page.getByRole('textbox', { name: '编辑排队要求' }).fill('核对实验图例的单位')
  await btn('保存修改').click()
  await queued.filter({ hasText: '核对实验图例的单位' }).waitFor()
  assert.match(await queued.innerText(), /1 张图片/)
  assert.ok(await btn('Steer').isDisabled())
  await input.fill('对照行号')
  await input.press('Enter')
  const textOnly = queued.filter({ hasText: '对照行号' })
  await textOnly.waitFor()
  assert.ok(await textOnly.getByRole('button', { name: 'Steer' }).isEnabled())
  await textOnly.getByRole('button', { name: '移出队列' }).click()

  const draft = await attach('下一张.png', 'green')
  await input.fill('留在草稿')
  gate.resolve()
  await page.waitForFunction(() => window.changes.length === 3 && !window.component.busy())
  assert.equal(messages.length, 3)
  assert.equal(messages[1].images, undefined)
  assert.equal(messages[2].mode, 'refine')
  assert.equal(messages[2].instruction, '核对实验图例的单位')
  assert.deepEqual(messages[2].images, [second])
  assert.equal(await input.inputValue(), '留在草稿')
  await btn('移除图片 ' + draft.name).click()
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))
  for (const image of [first, second, draft]) assert.ok(!stored.includes(image.data))
  assert.deepEqual(errors, [])
})

test('小编斜杠命令复用项目操作，初稿新建对话后微调命令只发给选中会话', { timeout: 35000 }, async t => {
  const { page, btn, errors, messages, input, mode } = await composerFixture(t)
  const selected = 'c'.repeat(32)
  const commands = [], created = []
  await page.route('**/api/write/projects/test/conversations', route => {
    created.push(route.request().postDataJSON())
    return route.fulfill({ json: { id: selected, title: '新对话' } })
  })
  await page.route('**/api/write/projects/test/assistant/commands', route => {
    const body = route.request().postDataJSON()
    commands.push(body)
    return route.fulfill({ json: body.command ? { ok: true } : { commands: [
      { name: 'plan', description: '下轮使用计划模式' },
      { name: 'review', description: 'Review changes' },
    ] } })
  })
  const list = page.getByRole('listbox', { name: '斜杠命令' })
  async function runCommand(name) {
    await btn('斜杠命令').click()
    await list.getByRole('option', { name: new RegExp('^/' + name + '\\b') }).click()
    assert.equal(await input.inputValue(), '/' + name + ' ')
    await input.press('Enter')
  }
  await runCommand('skills')
  await runCommand('compile')
  assert.deepEqual(await page.evaluate(() => window.projectActions), ['skills', 'compile'])
  const loaded = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/messages'))
  await runCommand('new')
  assert.equal(new URL((await loaded).url()).searchParams.get('conversationId'), selected)
  await btn('新对话').and(page.locator(':enabled')).waitFor()
  assert.deepEqual(created, [{ botId: 'editor' }])
  assert.equal(await input.inputValue(), '')

  await mode('refine')
  await runCommand('model')
  await page.getByRole('menu', { name: 'Harness' }).waitFor()
  await page.keyboard.press('Escape')
  await runCommand('plan')
  await btn('斜杠命令').and(page.locator(':enabled')).waitFor()
  const scope = { botId: 'editor', conversationId: selected, agent: 'codex' }
  assert.deepEqual(commands.filter(body => body.command), [{ ...scope, command: 'plan' }])
  assert.equal(messages.length, 0)
  await input.fill('/rev')
  await list.getByRole('option', { name: /\/review/ }).waitFor()
  await input.press('Enter')
  assert.equal(await input.inputValue(), '/review ')
  assert.equal(messages.length, 0)
  await input.pressSequentially('main.tex')
  await input.press('Enter')
  await page.waitForFunction(() => window.changes.length === 1 && !window.component.busy())
  assert.equal(messages.length, 1)
  assert.equal(messages[0].mode, 'refine')
  assert.equal(messages[0].conversationId, selected)
  assert.equal(messages[0].instruction, '/review main.tex')
  assert.deepEqual(errors, [])
})

test('Write 设置的小编折叠区只检测，显式创建并确认实时连接，与项目插头联动', { timeout: 45000 }, async t => {
  const { page, errors, creations, messages } = await assistantFixture(t, false, { settings: true })
  const project = page.locator('.ww-assistant')
  const settings = page.locator('.ww-settings')
  const shot = async (suffix = '') => {
    if (process.env.YY_TEST_SHOTS) await settings.screenshot({ path: '.cache/wa-settings' + suffix + '.png' })
  }
  const details = settings.locator('details').filter({ hasText: 'Orca · 小编' })
  const summary = details.locator('summary')
  const form = details.getByRole('form', { name: 'Orca · 小编 配置' })
  const button = (root, name) => root.getByRole('button', { name, exact: true })
  const connections = []
  await page.route('**/api/write/skills/projects', route => {
    assert.equal(route.request().method(), 'GET')
    return route.fulfill({ json: { projects: [
      { id: 'p1', name: '论文示例', available: true, skills: [{ name: 'latex-review', version: 'demo', available: true }] },
    ] } })
  })
  await page.route('**/api/skills/library/bot-skills', route => {
    assert.equal(route.request().method(), 'GET')
    const write = creations.length
      ? { state: 'ready', skills: ['native-writing'], agentOnly: [], conflicts: [], unknown: [] }
      : { state: 'missing' }
    return route.fulfill({ json: { write } })
  })
  await page.route('**/api/write/compilers', route => route.fulfill({ json: { engines: ['pdflatex'] } }))
  await page.route('**/api/write/assistant/live', route => {
    const data = route.request().postDataJSON()
    connections.push({ method: route.request().method(), ...data })
    return route.fulfill({ json: { connected: data.connect, pendingDisconnect: false } })
  })
  await project.locator('.wa-intro strong').waitFor()
  await page.evaluate(() => {
    const host = document.createElement('aside')
    host.style.cssText = 'position:fixed;right:0;top:0;width:620px;max-height:100vh;overflow:auto'
    document.querySelector('.yy-shell').append(host)
    window.disposeSettings = Controls.mountSettings(host)
  })
  await summary.filter({ hasText: '未创建' }).waitFor()
  await form.getByText('latex-review', { exact: true }).waitFor()
  await form.getByText('未创建原生 Bot', { exact: true }).waitFor()
  assert.ok(await details.evaluate(el => el.open))
  assert.ok(await form.isVisible())
  assert.doesNotMatch(await settings.innerText(), /小编与翻译|自动保存只更新工作区/)
  for (const [name, url] of [['下载 Orca', 'https://orca.dev/download'], ['Orca Bot 使用指南', 'https://orca.dev/docs/bots']]) {
    const link = details.getByRole('link', { name })
    assert.equal(await link.getAttribute('href'), url)
    assert.equal(await link.getAttribute('target'), '_blank')
  }
  await shot('-missing')
  await summary.click()
  assert.ok(await form.isHidden())
  await summary.click()
  assert.ok(await form.isVisible())
  assert.deepEqual(creations, [])
  assert.deepEqual(connections, [])

  await button(details, '创建小编').click()
  const create = page.getByRole('dialog', { name: '创建小编', exact: true })
  assert.equal(await create.getByLabel('Bot 名称').inputValue(), '小编')
  assert.equal(await create.getByLabel('Bot 身份').inputValue(), '论文写作')
  await button(create, '在 Orca 手动创建').click()
  const manual = page.getByRole('dialog', { name: '在 Orca 手动创建小编' })
  await manual.getByText('论文写作', { exact: true }).waitFor()
  await button(manual, '关闭').click()
  await button(create, '创建').click()
  assert.deepEqual(creations, [])
  await button(create, '连接并创建').click()
  await create.waitFor({ state: 'detached' })
  assert.deepEqual(creations, [{ confirm: true, purpose: '论文写作', agent: 'codex' }])
  await summary.filter({ hasText: 'Orca 原生 Bot' }).waitFor()
  await form.getByText('native-writing', { exact: true }).waitFor()
  assert.match(await form.innerText(), /Agent Codex · 模型 demo/)
  assert.doesNotMatch(await form.innerText(), /小译/)
  assert.ok(await button(details, '创建小编').isHidden())
  await project.locator('.wa-intro strong').filter({ hasText: '小编', hasNotText: '尚未就绪' }).waitFor()
  await shot()

  await button(details, '连接实时写作').click()
  const confirm = page.getByRole('dialog', { name: '连接实时写作' })
  await button(confirm, '取消').click()
  await confirm.waitFor({ state: 'hidden' })
  assert.deepEqual(connections, [])
  await button(details, '连接实时写作').click()
  await button(confirm, '确认连接').click()
  await button(details, '断开实时写作').waitFor()
  assert.equal(await button(details, '断开实时写作').getAttribute('aria-pressed'), 'true')
  await shot('-live')
  await button(project, '断开实时写作').click()
  await button(details, '连接实时写作').waitFor()
  assert.equal(await button(details, '连接实时写作').getAttribute('aria-pressed'), 'false')
  assert.deepEqual(connections, [{ method: 'POST', connect: true }, { method: 'POST', connect: false }])

  // Model IDs from the bot remain authoritative even with no local catalog.
  const draft = project.getByRole('textbox', { name: '输入写作要求' })
  await draft.fill('未发送的论文草稿')
  const custom = route => route.fulfill({ json: {
    reason: '', bots: [{ id: 'editor', name: '小编', agent: 'codex', model: 'paper-editor-42' }],
    agents: [], connected: false, pendingDisconnect: false, hint: '', purpose: '论文写作',
  } })
  await page.route('**/api/write/assistant', custom)
  await button(details, '重新检测').click()
  await form.getByText('模型 paper-editor-42', { exact: false }).waitFor()
  assert.equal(await project.getByRole('combobox', { name: '模型' }).inputValue(), 'paper-editor-42')
  assert.equal(await draft.inputValue(), '未发送的论文草稿')
  await page.unroute('**/api/write/assistant', custom)

  // A detected, but unavailable, agent should not invite duplicate bot creation.
  const unavailable = route => route.fulfill({ json: {
    reason: 'unavailable', bots: [], agents: [], connected: false, pendingDisconnect: true,
    hint: '请在 Orca 中检查小编的智能体是否可用。', purpose: '论文写作',
  } })
  await page.route('**/api/write/assistant', unavailable)
  await button(details, '重新检测').click()
  await summary.filter({ hasText: '暂不可用' }).waitFor()
  assert.ok(await button(details, '创建小编').isHidden())
  assert.doesNotMatch(await form.innerText(), /paper-editor-42/)
  await project.locator('.wa-intro strong').filter({ hasText: '尚未就绪' }).waitFor()
  // Revocation remains possible when the bot has been disabled in Orca.
  await button(details, '重新撤销实时配对').click()
  await button(details, '重新撤销实时配对').waitFor({ state: 'hidden' })
  assert.ok(await button(details, '连接实时写作').isHidden())
  await shot('-unavailable')
  assert.deepEqual(connections.slice(2), [{ method: 'POST', connect: false }])
  await page.unroute('**/api/write/assistant', unavailable)
  for (const [reason, label, hint] of [
    ['paused', '已暂停', '请在 Orca 中启用小编。'],
    ['disabled', 'Bot 已停用', '请在 Orca 中启用 Bot。'],
    ['ambiguous', '小编重名', '请只保留一个小编。'],
    ['failed', '检测失败', '请检查 Orca 后重新检测。'],
  ]) {
    await page.route('**/api/write/assistant', route => route.fulfill({ json: {
      bots: [], reason, hint, connected: false, purpose: '论文写作',
    } }), { times: 1 })
    await button(details, '重新检测').click()
    await summary.filter({ hasText: label }).waitFor()
    await project.locator('.wa-state').filter({ hasText: label }).waitFor()
    for (const owner of [details, project]) {
      assert.ok(await button(owner, '创建小编').isHidden())
      assert.doesNotMatch(await owner.innerText(), /未创建|请先创建/)
    }
  }
  await button(details, '重新检测').click()
  await summary.filter({ hasText: 'Orca 原生 Bot' }).waitFor()
  assert.match(await form.innerText(), /Agent Codex · 模型 demo/)
  await project.locator('.wa-intro strong').filter({ hasText: '小编', hasNotText: '尚未就绪' }).waitFor()
  assert.equal(await draft.inputValue(), '未发送的论文草稿')
  assert.equal(connections.length, 3)
  assert.equal(creations.length, 1)
  assert.deepEqual(messages, [])
  await page.evaluate(() => window.disposeSettings())
  await settings.waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
})

test('小编创建引导只在检测明确缺失时允许创建，重检失败不会沿用旧入口', { timeout: 40000 }, async t => {
  const {page, btn, errors, creations, messages} = await assistantFixture(t)
  const state = page.locator('.wa-state')
  await state.filter({hasText:'未创建'}).waitFor()
  let result = {reason:'paused', hint:'小编已暂停。'}
  await page.route('**/api/write/assistant', route => result
    ? route.fulfill({json:{bots:[], connected:false, purpose:'论文写作', ...result}})
    : route.fulfill({status:503}))
  await btn('创建小编').click()
  const form = page.getByRole('dialog', {name:'创建小编', exact:true})
  const action = name => form.getByRole('button', {name, exact:true})
  await action('在 Orca 手动创建').click()
  const manual = page.getByRole('dialog', {name:'在 Orca 手动创建小编'})
  await manual.getByRole('button', {name:'重新检测'}).click()
  await manual.getByText(result.hint).waitFor()
  assert.doesNotMatch(await manual.innerText(), /选择新建 Bot/)
  await manual.getByRole('button', {name:'关闭'}).click()
  await form.getByText(result.hint).waitFor()
  for (const [next, hint] of [
    [{reason:'unavailable',hint:'智能体不可用。'}, /智能体不可用/],
    [{reason:'disabled',hint:'Bot 功能已停用。'}, /Bot 功能已停用/],
    [{reason:'ambiguous',hint:'请只保留一个小编。'}, /只保留一个/],
    [null, /无法检测小编/],
  ]) {
    result = next
    await action('重新检测').click()
    await form.getByText(hint).waitFor()
    assert.ok(await action('创建').isDisabled())
    assert.ok(await action('在 Orca 手动创建').isDisabled())
  }
  result = {reason:'missing'}
  await action('重新检测').click()
  await action('创建').click({trial:true})
  await action('取消').click()
  await form.waitFor({state:'detached'})
  await btn('创建小编').waitFor()
  for (const [next, label] of [
    [null, '检测失败'], [{reason:'missing'}, '未创建'], [{hint:''}, '检测失败'],
    [{reason:'paused',hint:'小编已暂停。',creationPending:true}, '已暂停'],
  ]) {
    result = next
    await btn('重新检测小编').click()
    await state.filter({hasText:label}).waitFor()
    assert.equal(await btn('创建小编').isVisible(), label === '未创建')
  }
  await btn('撤销临时配对').waitFor()
  assert.equal(await page.locator('[data-guide="write-create-bot"]').count(), 0)
  await page.route('**/api/write/assistant/options', route => route.fulfill({json:{
    defaultAgent:'codex', agents:[{id:'codex',models:[],permissions:[]}], pendingDisconnect:true,
  }}))
  let revoked = 0
  await page.route('**/api/write/assistant/create/disconnect', route => {
    assert.deepEqual(route.request().postDataJSON(), {confirm:true})
    revoked++
    result.creationPending = false
    return route.fulfill({json:{pendingDisconnect:false}})
  })
  await btn('撤销临时配对').click()
  await action('重试撤销临时配对').waitFor()
  await action('重新检测').click()
  await action('重新检测').click({trial:true})
  await action('重试撤销临时配对').click()
  await form.getByText('小编已暂停。').waitFor()
  assert.ok(await action('创建').isDisabled())
  assert.equal(revoked, 1)
  await action('取消').click()
  await btn('撤销临时配对').waitFor({state:'hidden'})
  assert.deepEqual({errors,creations,messages}, {errors:[],creations:[],messages:[]})
})

test('小编项目配置、启用技能、显式引用、微调结果及一次性翻译', { timeout: 75000 }, async t => {
  const {page,btn,errors,messages,translations,creations} = await assistantFixture(t)
  const quote = 'This is a long quotation from a PDF. '.repeat(12)
  await page.locator('.wa-intro strong').waitFor()
  await btn('创建小编').click()
  const form = page.getByRole('dialog',{name:'创建小编'})
  assert.equal(await form.getByLabel('Bot 名称').inputValue(),'小编')
  await btn('在 Orca 手动创建').click()
  await page.getByRole('dialog',{name:'在 Orca 手动创建小编'}).getByRole('button',{name:'关闭'}).click()
  await btn('创建').click()
  await btn('返回修改').click()
  assert.equal(creations.length,0)
  await btn('创建').click()
  await btn('连接并创建').click()
  await form.waitFor({state:'detached'})
  assert.deepEqual(creations,[{confirm:true,purpose:'论文写作',agent:'codex'}])
  await btn('连接实时写作').click()
  await btn('取消').click()
  await page.locator('dialog').waitFor({state:'detached'})
  await page.evaluate(text=>window.component.quote({text,page:2,path:'main.tex',line:4,endLine:5}),quote)
  assert.equal(messages.length,0)
  assert.equal(await page.locator('.wa-quote').textContent(),quote)
  assert.ok(await page.locator('.wa-quote span').evaluate(el=>el.scrollWidth>el.clientWidth))
  assert.equal(await btn('代码绘图').count(),0)
  const instruction = '按表格中的数据画一张对比图'
  await page.getByRole('textbox',{name:'输入写作要求'}).fill(instruction)
  assert.equal(await btn('选择项目 Skills').count(), 0)
  assert.equal(await page.getByLabel('选择写作 Bot').count(), 0)
  const choice = name => page.getByRole('combobox',{name,exact:true})
  assert.equal(await choice('Harness').inputValue(),'codex')
  assert.equal(await choice('模型').inputValue(),'demo')
  await choice('思考强度').selectOption('high')
  await choice('模型').selectOption('other')
  assert.equal(await choice('思考强度').inputValue(),'')
  await choice('模型').selectOption('demo')
  await choice('思考强度').selectOption('low')
  await btn('重新检测小编').click()
  await page.waitForFunction(() => !document.querySelector('.wa-send').disabled)
  assert.equal(await choice('思考强度').inputValue(),'low')
  await btn('发送写作要求').click()
  await btn('查看更改').waitFor()
  assert.equal(await page.locator('.wa-added').innerText(),'+5')
  assert.equal(await page.locator('.wa-removed').innerText(),'−2')
  assert.equal(messages[0].reference.text,quote)
  assert.deepEqual(messages[0].skills,['plot'])
  assert.equal(messages[0].botId,'editor')
  assert.equal(messages[0].conversationId,'default')
  assert.equal(Object.hasOwn(messages[0],'repairId'),false)
  assert.deepEqual(messages[0].selection,{agent:'codex',model:'demo',effort:'low'})
  assert.equal(messages[0].instruction, instruction)
  assert.deepEqual(await page.evaluate(()=>window.changes),[[['main.tex'],'v1']])
  await btn('撤销').waitFor()
  if (process.env.YY_TEST_SHOTS) await page.locator('.ww-assistant').screenshot({path:'.cache/wa-draft.png'})
  await checkRefineOptions(page,choice)
  await page.evaluate(()=>{window.enabled = []})
  assert.equal(await btn('代码绘图').count(),0)
  assert.equal(await page.locator('.wa-transcript').isVisible(),false)
  await page.getByRole('textbox',{name:'输入写作要求'}).fill('只改一处')
  await btn('发送写作要求').click()
  await page.waitForFunction(()=>window.changes.length===2)
  assert.equal(messages[1].reference,undefined)
  assert.equal(messages[1].mode,'refine')
  assert.equal(messages[1].botId,'editor')
  assert.deepEqual(messages[1].skills,[])
  assert.deepEqual(messages[1].selection,{agent:'copilot',model:'second'})
  assert.equal(await page.locator('.wa-transcript').isVisible(),false)
  await page.evaluate(text=>window.component.quote({text,page:2,path:'main.tex',line:4,endLine:5}),quote)
  await page.emulateMedia({colorScheme:'dark'})
  await page.setViewportSize({width:320,height:640})
  await page.locator('.ww-project').evaluate(node=>node.style.width='320px')
  assert.ok(await page.locator('.ww-assistant').evaluate(el=>el.scrollWidth<=el.clientWidth))
  if (process.env.YY_TEST_SHOTS) await page.locator('.ww-assistant').screenshot({path:'.cache/wa-refine.png'})
  await page.getByRole('button',{name:/^选择写作配置/}).click()
  await page.getByRole('menuitemradio',{name:'Codex'}).click()
  await btn('返回Harness').click()
  for (const name of ['Codex','GPT-6.3-Astra','Low']) {
    const item = page.getByRole('menuitemradio',{name,exact:true})
    await item.waitFor()
    const rect = await item.boundingBox()
    assert.ok(rect.x>=0 && rect.x+rect.width<=320 && rect.y>=0 && rect.y+rect.height<=640)
    await item.click()
  }
  assert.equal(await page.getByRole('menu').count(),0)
  assert.equal(await page.locator('.wa-quote').textContent(),quote)
  await page.setViewportSize({width:1200,height:840})
  await page.evaluate(()=>window.translation())
  await btn('允许并翻译').waitFor()
  assert.equal(translations.length,0)
  await page.getByLabel('翻译模型').selectOption('two')
  await btn('允许并翻译').click()
  await page.getByText('仅此一次译文').waitFor()
  assert.deepEqual(translations,[{ provider:'thirdparty',model:'two',revision:'v3',text:'Example private text',source:'en',target:'zh' }])
  await btn('关闭翻译').click()
  await page.locator('.ww-translate').waitFor({state:'detached'})
  assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)),/仅此一次译文|private text|long quotation/)
  await page.evaluate(()=>window.translation())
  await page.getByText('仅此一次译文').waitFor()
  await page.getByLabel('翻译模型').selectOption('one')
  await btn('允许并翻译').waitFor()
  assert.equal(translations.length,2)
  await page.keyboard.press('Escape')
  await page.locator('.ww-translate').waitFor({state:'detached'})
  assert.deepEqual(errors,[])
})

test('Write 独立请求 YY 翻译接口，服务恢复和配置变化后重新获取列表并核对授权', {timeout:45000}, async t => {
  const { page, errors } = await assistantFixture(t, true)
  const btn = name => page.getByRole('button', { name, exact: true })
  let checks = 0
  const sends = []
  await page.route('**/api/read/providers?cached=true', route => {
    assert.equal(route.request().method(), 'GET')
    if (++checks === 1) return route.fulfill({ status: 503, json: { detail: 'Read 后台已停止' } })
    return route.fulfill({ json: [{
      id: 'thirdparty', name: '示例服务', kind: 'llm', models: ['one'],
      revision: 'v' + checks, local: false, configured: true,
    }] })
  })
  await page.route('**/api/read/translate', route => {
    const req = route.request()
    assert.equal(req.method(), 'POST')
    assert.equal(req.headers()['x-yy-action'], '1')
    assert.equal(req.headers()['content-type'], 'application/json')
    sends.push(req.postDataJSON())
    if (sends.length === 1) return route.fulfill({ status: 409, json: { detail: '配置已更新' } })
    return route.fulfill({ json: { text: '新配置译文' } })
  })
  await page.evaluate(() => window.translation())
  await page.getByText('Read 后台已停止').waitFor()
  await page.locator('.ww-translate').getByRole('button', { name: '重新检测' }).click()
  await btn('允许并翻译').click()
  await page.getByText('配置已更新').waitFor()
  await page.locator('.ww-translate').getByRole('button', { name: '重试' }).click()
  await btn('允许并翻译').waitFor()
  assert.equal(sends.length, 1)
  await btn('允许并翻译').click()
  await page.getByText('新配置译文').waitFor()
  assert.deepEqual(sends, ['v2', 'v3'].map(revision => ({
    provider: 'thirdparty', model: 'one', revision, text: 'Example private text', source: 'en', target: 'zh',
  })))
  assert.deepEqual(errors, [])
})

test('Write 翻译仅在选中待检测的小译后查询 Orca，确认前不发送原文', {timeout:45000}, async t => {
  const { page, errors, translations } = await assistantFixture(t, true)
  const engine = page.getByLabel('翻译引擎')
  const bot = { id:'orca', name:'小译', kind:'llm', local:false, agent:'codex' }
  let probes = 0
  await page.route('**/api/read/providers?cached=true', route => route.fulfill({ json: [
    { id:'thirdparty', name:'示例服务', kind:'llm', models:['one'], revision:'v1', local:false, configured:true },
    { ...bot, models:[], configured:false, needsProbe:true },
  ] }))
  await page.route('**/api/read/providers', route => {
    probes++
    return route.fulfill({ json: [
      { ...bot, models:['new-model'], configured:true, revision:'v2', botMode:'native' },
    ] })
  })
  await page.evaluate(() => window.translation())
  await page.getByText(/翻译选段将发给 示例服务/).waitFor()
  assert.equal(probes, 0)
  await engine.selectOption('orca')
  await page.getByText(/Orca 原生 Bot「小译」.*new-model/).waitFor()
  assert.equal(probes, 1)
  assert.deepEqual(translations, [])
  await page.getByRole('button', {name:'允许并翻译'}).click()
  await page.getByText('仅此一次译文').waitFor()
  assert.deepEqual(translations, [{
    provider:'orca', model:'new-model', revision:'v2', text:'Example private text', source:'en', target:'zh',
  }])
  assert.deepEqual(errors, [])
})

test('小编新建、切换对话按项目隔离，草稿和暂停的队列不会串到别的对话', {timeout:45000}, async t => {
  const extra = 'a'.repeat(32)
  const message = text => ({role:'assistant',text,files:[]})
  // Both projects deliberately share the same Bot and conversation IDs.
  const projects = {
    test: {default:{title:'甲的摘要', messages:[message('甲的摘要原文')]}},
    second: {
      default:{title:'乙的引言', messages:[message('乙的引言原文')]},
      [extra]:{title:'乙的实验', messages:[message('乙的实验原文')]},
    },
  }
  const created = [], sent = [], reads = [], unexpected = []
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  async function routeProjects(route) {
    const request = route.request()
    const {pathname,searchParams} = new URL(request.url())
    const [,id,resource] = pathname.match(/^\/api\/write\/projects\/([^/]+)\/(\w+|assistant\/previous)$/) || []
    const project = projects[id]
    const body = request.method() === 'POST' ? request.postDataJSON() : undefined
    const bot = body ? body.botId : searchParams.get('botId')
    const conversationId = body ? body.conversationId : searchParams.get('conversationId')
    const thread = project?.[conversationId]
    if (project && bot === 'editor') {
      if (resource === 'conversations') {
        if (!body) return route.fulfill({json:Object.entries(project).map(([id,c])=>({id,title:c.title}))})
        created.push([id,body])
        project[extra] = {title:'新对话', messages:[]}
        return route.fulfill({json:{id:extra,title:project[extra].title}})
      }
      if (thread && resource === 'assistant/previous' && !body) return route.fulfill({json:{available:false}})
      if (thread && resource === 'messages' && !body) {
        reads.push([id,conversationId])
        return route.fulfill({json:thread.messages})
      }
      if (thread && resource === 'assistant' && body) {
        sent.push([id,conversationId,body.instruction])
        const reply = message('已处理' + body.instruction)
        const interrupted = body.instruction === '甲的首轮'
        if (interrupted) await release.promise
        else {
          if (thread.title === '新对话') thread.title = body.instruction
          thread.messages.push({role:'user',text:body.instruction,files:[]},reply)
        }
        const frame = interrupted ? {error:'模拟中断'} : {done:true,...reply,revision:body.revision}
        return route.fulfill({contentType:'application/x-ndjson',body:JSON.stringify(frame)+'\n'})
      }
    }
    unexpected.push([request.method(),pathname,bot,conversationId])
    return route.fulfill({status:400,json:{detail:'项目、Bot 或对话不匹配'}})
  }
  const {page,btn,errors} = await assistantFixture(t,true,{routeProjects})
  const input = page.getByRole('textbox',{name:'输入写作要求'})
  const log = page.getByRole('log',{name:'项目写作对话'})
  const menu = page.getByRole('menu',{name:'项目对话'})
  const item = name => menu.getByRole('menuitemradio',{name,exact:true})
  async function switchable() {
    await btn('新对话').and(page.locator(':enabled')).waitFor()
    await btn('切换对话').and(page.locator(':enabled')).waitFor()
  }
  async function switchTo(current,next,excluded) {
    await btn('切换对话').click()
    await item(current).waitFor()
    assert.equal(await item(current).getAttribute('aria-checked'),'true')
    assert.doesNotMatch(await menu.innerText(),excluded)
    await item(next).click()
  }
  await log.getByText('甲的摘要原文').waitFor()
  await input.fill('尚未发送')
  await switchable()
  await page.evaluate(()=>window.component.quote({text:'甲的引用',path:'main.tex',line:2,endLine:2}))
  await switchable()
  await btn('新对话').click()
  await log.getByText('甲的摘要原文').waitFor({state:'hidden'})
  assert.equal(await input.inputValue(),'')
  assert.ok(await btn('取消引用').isHidden())
  assert.deepEqual(created,[['test',{botId:'editor'}]])
  await input.fill('甲的首轮')
  await btn('发送写作要求').click()
  await btn('停止生成').waitFor()
  await input.fill('甲的排队任务')
  await btn('加入队列').click()
  await page.locator('.wa-queue-item').waitFor()
  await switchable()
  release.resolve()
  await btn('继续队列').waitFor()
  assert.equal(await input.inputValue(),'')
  await log.getByText('甲的首轮',{exact:true}).waitFor()
  assert.equal(await btn('恢复草稿').count(),0)
  await input.fill('甲的新草稿')
  // A second tab chose the original chat. Reconnecting this tab must retain
  // its own draft and paused queue on the newly created conversation.
  await page.evaluate(()=>{
    const key = 'yy.write.writer-conversation.' + JSON.stringify(['test','editor'])
    localStorage.setItem(key,JSON.stringify('default'))
  })
  const restored = page.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/messages'))
  await btn('重新检测小编').click()
  assert.equal(new URL((await restored).url()).searchParams.get('conversationId'),extra)
  assert.equal(await input.inputValue(),'甲的新草稿')
  // A paused queue pins only its own thread. The other paper chat can still run.
  await switchable()
  await switchTo('新对话','甲的摘要',/乙的/)
  await log.getByText('甲的摘要原文').waitFor()
  assert.doesNotMatch(await log.innerText(),/排队任务|模拟中断/)
  assert.equal(await input.inputValue(),'尚未发送')
  assert.equal(await page.locator('.wa-quote:visible span').innerText(),'甲的引用')
  assert.ok(await btn('继续队列').isHidden())
  await btn('取消引用').click()
  await input.fill('甲的旧对话要求')
  await input.press('Enter')
  await log.getByText('已处理甲的旧对话要求').waitFor()
  assert.deepEqual(sent.map(item=>item[2]),['甲的首轮','甲的旧对话要求'])
  await switchTo('甲的摘要','新对话',/乙的/)
  await btn('继续队列').waitFor()
  assert.equal(await input.inputValue(),'甲的新草稿')
  assert.ok(await btn('取消引用').isHidden())
  await btn('继续队列').click()
  await log.getByText('已处理甲的排队任务').waitFor()
  assert.equal(await input.inputValue(),'甲的新草稿')
  await input.fill('')
  assert.doesNotMatch(await log.innerText(),/摘要原文|旧对话要求/)
  await page.evaluate(()=>window.openProject('second'))
  await log.getByText('乙的引言原文').waitFor()
  assert.doesNotMatch(await log.innerText(),/甲的/)
  await switchTo('乙的引言','乙的实验',/甲的|新对话/)
  await log.getByText('乙的实验原文').waitFor()
  await input.fill('乙的对话要求')
  await btn('发送写作要求').click()
  await log.getByText('已处理乙的对话要求').waitFor()
  assert.doesNotMatch(await log.innerText(),/甲的|乙的引言/)
  await switchTo('乙的实验','乙的引言',/甲的/)
  await log.getByText('乙的引言原文').waitFor()
  await page.evaluate(()=>window.openProject('test'))
  await log.getByText('已处理甲的排队任务').waitFor()
  assert.doesNotMatch(await log.innerText(),/乙的|甲的摘要原文/)
  assert.deepEqual(sent,[
    ['test',extra,'甲的首轮'],['test','default','甲的旧对话要求'],
    ['test',extra,'甲的排队任务'],['second',extra,'乙的对话要求'],
  ])
  assert.deepEqual(reads.slice(-4),[['second','default'],['second',extra],['second','default'],['test',extra]])
  assert.deepEqual(unexpected,[])
  assert.deepEqual(errors,[])
})

test('后台任务结果未确认时暂停同项目的另一对话，切换保留排队编辑，手动继续才发送', { timeout: 30000 }, async t => {
  const second = 'c'.repeat(32)
  const { page, btn, errors, messages, held } = await assistantFixture(t, true, {
    buildFeedback: true,
    routeProjects: route => new URL(route.request().url()).pathname.endsWith('/conversations')
      ? route.fulfill({ json: [{ id: buildThread, title: '甲对话' }, { id: second, title: '乙对话' }] })
      : route.fallback(),
  })
  const input = page.getByRole('textbox', { name: '输入写作要求' })
  const edit = page.getByRole('textbox', { name: '编辑排队要求' })
  const log = page.getByRole('log', { name: '项目写作对话' })
  const sent = () => messages.map(m => [m.conversationId, m.instruction])
  const jump = async name => {
    await btn('切换对话').click()
    await page.getByRole('menuitemradio', { name, exact: true }).click()
  }
  const gate = Promise.withResolvers()
  held.set('甲的任务', gate.promise)
  try {
    await page.locator('.wa-intro strong').waitFor()
    await input.fill('甲的任务')
    const first = page.waitForRequest('**/api/write/projects/test/assistant')
    await input.press('Enter')
    await first
    await jump('乙对话')
    await input.fill('乙的初稿')
    await btn('加入队列').click()
    await btn('编辑要求').click()
    await edit.fill('乙的修订稿')
    await jump('甲对话')
    await log.getByText('甲的任务', { exact: true }).waitFor()
    assert.ok(await edit.isHidden())
    await jump('乙对话')
    await edit.waitFor()
    assert.equal(await edit.inputValue(), '乙的修订稿')
    await btn('保存修改').click()
    await input.fill('尚未发送的乙草稿')
    assert.deepEqual(sent(), [[buildThread, '甲的任务']])
    // No verified before/revision/files. Another chat must not write to the same project yet.
    gate.resolve({ error: '无法确认任务是否仍在运行' })
    await btn('继续队列').waitFor()
    assert.equal(await input.inputValue(), '尚未发送的乙草稿')
    assert.ok(await log.getByText('无法确认任务是否仍在运行').isHidden())
    await jump('甲对话')
    await log.getByText('无法确认任务是否仍在运行').waitFor()
    assert.ok(await btn('继续队列').isHidden())
    await jump('乙对话')
    await btn('继续队列').waitFor()
    assert.match(await page.locator('.wa-pending').innerText(), /乙的修订稿/)
    assert.equal(await page.evaluate(() => window.component.queued()), 1)
    assert.deepEqual(sent(), [[buildThread, '甲的任务']])
    await btn('继续队列').click()
    await log.getByText('测试回复', { exact: true }).waitFor()
    await page.waitForFunction(() => !window.component.busy())
    assert.deepEqual(sent(), [[buildThread, '甲的任务'], [second, '乙的修订稿']])
    assert.equal(await page.evaluate(() => window.component.queued()), 0)
    assert.equal(await input.inputValue(), '尚未发送的乙草稿')
    assert.deepEqual(errors, [])
  } finally {
    gate.resolve({ error: '测试结束' })
  }
})

test('已有对话重新检测时，等待对话列表期间新输入的内容与引用仍保留在原对话', { timeout: 30000 }, async t => {
  const { page, btn, messages, errors } = await assistantFixture(t, true, { buildFeedback: true })
  const input = page.getByRole('textbox', { name: '输入写作要求' })
  await page.locator('.wa-intro strong').waitFor()
  const gate = Promise.withResolvers()
  await page.route('**/api/write/projects/test/conversations?*', async route => {
    await gate.promise
    return route.fallback()
  })
  const checking = page.waitForRequest('**/api/write/projects/test/conversations?*')
  await btn('重新检测小编').click()
  await checking
  try {
    await input.fill('检测时输入的内容')
    await page.evaluate(() => window.component.quote({ text: '检测中的引用', path: 'main.tex', line: 1, endLine: 1 }))
    assert.ok(await btn('发送写作要求').isDisabled())
  } finally {
    gate.resolve()
  }
  await btn('重新检测小编').and(page.locator(':enabled')).waitFor()
  assert.equal(await input.inputValue(), '检测时输入的内容')
  assert.equal(await page.locator('.wa-quote:visible span').innerText(), '检测中的引用')
  assert.deepEqual(messages, [])
  await btn('发送写作要求').click()
  await page.getByRole('log').getByText('测试回复', { exact: true }).waitFor()
  assert.deepEqual(messages.map(m => [m.conversationId, m.instruction, m.reference?.text]),
    [[buildThread, '检测时输入的内容', '检测中的引用']])
  assert.deepEqual(errors, [])
})

for (const [mode, title] of [['draft', '初稿'], ['refine', '微调']]) {
  test(title + '运行时新建与切换对话，后台队列依顺序执行，草稿引用和历史不串线', { timeout: 45000 }, async t => {
    const second = 'c'.repeat(32)
    const chats = { default: { title: '原对话', messages: [] } }
    const calls = [], created = []
    const order = ['原任务一', '原任务二', '新任务一']
    const gates = new Map(order.map(text => [text, Promise.withResolvers()]))
    let running = 0, peak = 0
    async function routeProjects(route) {
      const req = route.request()
      const url = new URL(req.url())
      const body = req.method() === 'POST' ? req.postDataJSON() : undefined
      if (url.pathname.endsWith('/conversations')) {
        if (!body) return route.fulfill({ json: Object.entries(chats).map(([id, chat]) => ({ id, title: chat.title })) })
        created.push(body)
        chats[second] = { title: '新对话', messages: [] }
        return route.fulfill({ json: { id: second, title: chats[second].title } })
      }
      const chat = chats[body?.conversationId ?? url.searchParams.get('conversationId')]
      if (url.pathname.endsWith('/messages')) return route.fulfill({ json: chat.messages })
      if (!url.pathname.endsWith('/assistant')) return route.fallback()
      calls.push(body)
      peak = Math.max(peak, ++running)
      await gates.get(body.instruction)?.promise
      running--
      const revision = 'v' + (order.indexOf(body.instruction) + 2)
      const answer = { role: 'assistant', text: '已处理' + body.instruction, files: [], revision }
      chat.messages.push({ role: 'user', text: body.instruction, files: [] }, answer)
      if (chat.title === '新对话') chat.title = body.instruction
      return route.fulfill({ contentType: 'application/x-ndjson',
        body: JSON.stringify({ done: true, ...answer, before: body.revision }) + '\n' })
    }
    const { page, btn, errors } = await assistantFixture(t, true, { routeProjects, buildFeedback: true })
    const input = page.getByRole('textbox', { name: '输入写作要求', exact: true })
    const bot = page.locator('.ww-assistant:visible')
    const queued = bot.locator('.wa-queue-item:visible')
    const background = bot.locator('.wa-background:visible')
    const log = page.getByRole('log', { name: '项目写作对话' })
    const runningText = mode === 'draft' ? bot.locator('.wa-user:visible') : bot.locator('.wa-current:visible')
    const menu = page.getByRole('menu', { name: '项目对话' })
    const jump = async name => {
      await btn('切换对话').click()
      await menu.getByRole('menuitemradio', { name, exact: true }).click()
    }
    const quote = text => page.evaluate(value =>
      window.component.quote({ text: value, path: 'main.tex', line: 2, endLine: 2 }), text)
    const queue = async text => {
      await input.fill(text)
      await btn('加入队列').click()
      await queued.filter({ hasText: text }).waitFor()
      assert.equal(await input.inputValue(), '')
    }
    const waitForSend = () => page.waitForRequest('**/api/write/projects/test/assistant')
    const verifyDraft = async prefix => {
      await bot.locator('.wa-quote:visible span').filter({ hasText: prefix + '引用' }).waitFor()
      assert.equal(await input.inputValue(), prefix + '草稿')
    }
    const project = page.locator('.ww-project')
    await project.evaluate((el, mode) => {
      el.style.width = '1150px'
      el.style.setProperty('--left', '48%')
      el.dataset.mode = mode
    }, mode)
    try {
      await input.fill(order[0])
      const firstRequest = waitForSend()
      await btn('发送写作要求').click()
      await firstRequest
      await queue(order[1])
      await input.fill('原草稿')
      await quote('原引用')
      await btn('新对话').click()
      await background.waitFor()
      assert.deepEqual(created, [{ botId: 'editor' }])
      assert.equal(await input.inputValue(), '')
      assert.equal(await queued.count(), 0)
      assert.doesNotMatch(await bot.innerText(), /原任务|原引用|原草稿/)
      await queue(order[2])
      await input.fill('新草稿')
      await quote('新引用')
      assert.equal(await queued.count(), 1)
      assert.equal(await queued.getByRole('button', { name: 'Steer' }).and(page.locator(':enabled')).count(), 0)
      assert.deepEqual(calls.map(c => c.instruction), order.slice(0, 1))
      if (process.env.YY_TEST_SHOTS) await bot.screenshot({ path: '.cache/wa-background-' + mode + '.png' })

      // The active task and its own queue can be revisited before either request has settled.
      await background.click()
      await runningText.filter({ hasText: order[0] }).waitFor()
      await verifyDraft('原')
      assert.equal(await queued.count(), 1)
      assert.match(await queued.innerText(), /原任务二/)
      assert.doesNotMatch(await bot.innerText(), /新任务|新引用|新草稿/)
      await jump('新对话')
      await verifyDraft('新')
      const nextRequest = waitForSend()
      gates.get(order[0]).resolve()
      assert.equal((await nextRequest).postDataJSON().instruction, order[1])
      await verifyDraft('新')
      assert.equal(await queued.count(), 1)
      assert.doesNotMatch(await bot.innerText(), /原任务|原引用|原草稿/)
      await background.click()
      await runningText.filter({ hasText: order[1] }).waitFor()
      await verifyDraft('原')
      assert.equal(await queued.count(), 0)

      // All three tasks belong to the same working tree. B1 starts after A2 applies its revision.
      const lastRequest = waitForSend()
      gates.get(order[1]).resolve()
      assert.equal((await lastRequest).postDataJSON().instruction, order[2])
      await background.waitFor()
      await verifyDraft('原')
      assert.doesNotMatch(await bot.innerText(), /新任务|新引用|新草稿/)
      await background.click()
      await runningText.filter({ hasText: order[2] }).waitFor()
      await verifyDraft('新')
      gates.get(order[2]).resolve()
      await page.waitForFunction(() => window.changes.length === 3 && !window.component.busy())
      assert.equal(peak, 1)
      assert.deepEqual(calls.map(c => c.instruction), order)
      assert.deepEqual(calls.map(c => c.conversationId), ['default', 'default', second])
      assert.deepEqual(calls.map(c => c.revision), ['v1', 'v2', 'v3'])
      assert.ok(calls.every(c => c.mode === mode && !c.reference && c.botId === 'editor'))
      assert.equal(new Set(calls.map(c => c.turnId)).size, 3)
      assert.equal(await queued.count(), 0)
      await project.evaluate(el => el.dataset.mode = 'draft')
      await log.getByText('已处理新任务一', { exact: true }).waitFor()
      assert.doesNotMatch(await log.innerText(), /原任务/)
      await jump('原对话')
      await log.getByText('已处理原任务二', { exact: true }).waitFor()
      assert.equal(await log.getByText('已处理原任务一', { exact: true }).count(), 1)
      assert.doesNotMatch(await log.innerText(), /新任务/)
      await verifyDraft('原')
      await jump('新任务一')
      await verifyDraft('新')
      assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /原草稿|新草稿|原引用|新引用/)
      assert.deepEqual(errors, [])
    } finally {
      for (const gate of gates.values()) gate.resolve()
    }
  })
}

test('小编消息操作区分用户和助手，回复关联原消息，分支和回溯保留原对话', {timeout:45000}, async t => {
  let seq = 0
  const stamp = '2026-01-12T06:47:00Z'
  const msg = (role,text) => ({id:(++seq).toString(16).padStart(32,'0'),role,text,createdAt:stamp,files:[]})
  const user = msg('user','完善论文摘要')
  const answer = msg('assistant','建议增加对比实验')
  const original = [{...msg('user','旧消息'),createdAt:null},msg('assistant','旧答案'),user,answer]
  const threads = {default:original}
  const forks = [], writes = []
  const release = Promise.withResolvers()
  t.after(()=>release.resolve())
  async function routeProjects(route) {
    const req = route.request()
    const url = new URL(req.url())
    const body = req.method() === 'POST' ? req.postDataJSON() : undefined
    const id = body?.conversationId ?? url.searchParams.get('conversationId')
    const thread = threads[id]
    if (url.pathname.endsWith('/conversations')) {
      if (!body) return route.fulfill({json:Object.keys(threads).map(id=>({id,title:id}))})
      forks.push(body)
      const next = String(forks.length).repeat(32)
      threads[next] = thread.slice(0,thread.findIndex(m=>m.id===body.messageId)+(body.action==='branch'?1:0))
      return route.fulfill({json:{id:next,title:body.action}})
    }
    if (url.pathname.endsWith('/messages')) return route.fulfill({json:thread})
    if (!url.pathname.endsWith('/assistant')) return route.fallback()
    writes.push(body)
    if (body.instruction === '等待') await release.promise
    const frame = value => route.fulfill({contentType:'application/x-ndjson',body:JSON.stringify(value)+'\n'})
    if (body.instruction === '失败') return frame({error:'暂时失败'})
    const userMessage = msg('user',body.instruction)
    const assistantMessage = msg('assistant','收到' + body.instruction)
    if (body.replyTo) userMessage.replyTo = thread.find(m=>m.id===body.replyTo)
    thread.push(userMessage,assistantMessage)
    const build = body.instruction === '排队回复'
    return frame({done:true,userMessage,assistantMessage,text:assistantMessage.text,
      files:[],revision:body.revision,...(build && {compile:'compile'})})
  }
  const {page,btn,errors} = await assistantFixture(t,true,{routeProjects,buildFeedback:true})
  const input = page.getByRole('textbox',{name:'输入写作要求'})
  const log = page.getByRole('log')
  const row = text => log.locator('.wa-message').filter({has:page.locator('.wa-content').and(page.getByText(text,{exact:true}))})
  const tool = (text,name) => row(text).getByRole('button',{name,exact:true})
  await page.evaluate(()=>{
    document.querySelector('.ww-project').style.width = '320px'
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text}}})
  })
  await tool(answer.text,'回复').waitFor()
  if (process.env.YY_TEST_SHOTS) {
    await tool(answer.text,'创建分支').hover()
    await page.locator('.ww-assistant').screenshot({path:'.cache/wa-message-narrow.png'})
  }
  const order = text => row(text).locator('.wa-message-tools').evaluate(el=>
    [...el.children].map(child=>child.getAttribute('aria-label') || child.tagName))
  assert.deepEqual(await order(user.text),['复制','回复','TIME','回溯到此处'])
  assert.deepEqual(await order(answer.text),['复制','回复','创建分支','将此消息滚动到顶部','TIME'])
  assert.equal(await row('旧消息').locator('time').count(),0)
  assert.match(await row(answer.text).locator('time').innerText(),/^\d\d:\d\d$/)
  assert.equal(await row(answer.text).locator('time').getAttribute('datetime'),stamp)
  await tool(user.text,'复制').click()
  assert.equal(await page.evaluate(()=>window.copied),user.text)
  await tool(answer.text,'复制').click()
  assert.equal(await page.evaluate(()=>window.copied),answer.text)
  for (const [width,selector] of [[320,'.ww-grid'],[1200,'.wa-transcript']]) {
    await page.locator('.ww-project').evaluate((el,w)=>el.style.width=w+'px',width)
    await tool(answer.text,'将此消息滚动到顶部').click()
    const position = await row(answer.text).evaluate((el,selector)=>{
      const viewport = el.closest(selector)
      return {offset:el.getBoundingClientRect().top-viewport.getBoundingClientRect().top,
        fits:viewport.scrollWidth<=viewport.clientWidth}
    },selector)
    assert.ok(Math.abs(position.offset) <= 1 && position.fits, JSON.stringify(position))
  }
  await tool(user.text,'回溯到此处').click()
  const confirmation = page.getByRole('dialog',{name:'回溯到此处'})
  await confirmation.getByText(/项目文件不会回滚/).waitFor()
  await confirmation.getByRole('button',{name:'取消'}).click()
  assert.equal(forks.length,0)
  await tool(answer.text,'创建分支').click()
  await page.waitForFunction(()=>document.querySelector('[aria-label="切换对话"]').title.endsWith('branch'))
  assert.deepEqual(forks,[{botId:'editor',conversationId:'default',messageId:answer.id,action:'branch'}])
  await tool(user.text,'回溯到此处').click()
  await btn('确认回溯').click()
  await page.waitForFunction(()=>document.querySelector('textarea').value==='完善论文摘要')
  assert.deepEqual(forks[1],{botId:'editor',conversationId:'1'.repeat(32),messageId:user.id,action:'rewind'})
  assert.equal(await row(user.text).count(),0)
  assert.equal(writes.length,0)
  assert.ok(await tool('旧答案','创建分支').isDisabled())
  await input.fill('')
  await btn('切换对话').click()
  await page.getByRole('menuitemradio',{name:'default'}).click()
  await tool(user.text,'回复').press('Enter')
  assert.ok(await input.evaluate(el=>el===document.activeElement))
  if (process.env.YY_TEST_SHOTS) {
    await page.emulateMedia({colorScheme:'dark'})
    await page.locator('.ww-assistant').screenshot({path:'.cache/wa-message-dark.png'})
  }
  await btn('切换对话').click()
  await page.getByRole('menuitemradio',{name:'branch',exact:true}).click()
  await btn('取消回复').waitFor({state:'hidden'})
  await btn('切换对话').click()
  await page.getByRole('menuitemradio',{name:'default',exact:true}).click()
  await btn('取消回复').waitFor()
  assert.equal(await page.locator('.wa-reply-draft:visible span').innerText(),user.text)
  await btn('取消回复').click()
  await input.fill('等待')
  await input.press('Enter')
  await btn('停止生成').waitFor()
  await tool(answer.text,'回复').click()
  await input.fill('排队回复')
  await input.press('Enter')
  await page.locator('.wa-queue-item').waitFor()
  assert.ok(await btn('Steer').isDisabled())
  assert.ok(await tool(answer.text,'创建分支').isDisabled())
  release.resolve()
  await tool('收到排队回复','创建分支').waitFor()
  await page.waitForFunction(()=>!window.component.busy())
  assert.equal(writes.length,2)
  assert.equal(writes[1].replyTo,answer.id)
  assert.equal(writes[1].reply,undefined)
  assert.equal(writes[1].repairId,undefined)
  assert.deepEqual(await page.evaluate(()=>window.builds),[])
  assert.equal(await row('排队回复').locator('.wa-reply-preview span').innerText(),answer.text)
  await tool(user.text,'回复').click()
  await page.evaluate(()=>window.component.quote({text:'原引用',path:'main.tex',line:2,endLine:2}))
  await input.fill('失败')
  await input.press('Enter')
  await log.getByText('暂时失败',{exact:true}).waitFor()
  await page.waitForFunction(()=>!window.component.busy())
  assert.equal(writes[2].replyTo,user.id)
  assert.equal(writes[2].reference.text,'原引用')
  assert.equal(await row('失败').locator('.wa-reply-preview span').innerText(),user.text)
  assert.equal(await input.inputValue(),'')
  assert.equal(await page.locator('.wa-reply-draft span').count(),0)
  assert.ok(await page.locator('.wa-quote').isHidden())
  assert.equal(await page.evaluate(()=>window.component.hasDraft()),false)
  assert.ok(await btn('切换对话').isEnabled())
  await btn('重新检测小编').click()
  await row('排队回复').locator('.wa-reply-preview').waitFor()
  assert.equal(await input.inputValue(),'')
  assert.equal(await page.locator('.wa-reply-draft span').count(),0)
  assert.ok(await page.locator('.wa-quote').isHidden())
  assert.deepEqual(errors,[])
})

// The streamed messages and all replies stay inside the browser fixture. No Orca
// instance or external permission provider participates in these tests.
async function promptFixture(t, realtime = false) {
  const { page, btn, errors } = await assistantFixture(t, true, { buildFeedback: true })
  const project = page.locator('.ww-project')
  const input = page.getByRole('textbox', { name: '输入写作要求', exact: true })
  const approval = page.getByRole('region', { name: '工具审批' })
  const question = page.getByRole('region', { name: '回答问题' })
  const responses = []
  const failures = []
  const live = []
  await page.route('**/api/write/assistant/live', route => {
    live.push(route.request().postDataJSON())
    return route.fulfill({ json: { connected: true, pendingDisconnect: false } })
  })
  await page.route('**/api/write/projects/test/assistant/respond', route => {
    const request = route.request()
    responses.push({ method: request.method(), ...request.postDataJSON() })
    const status = failures.shift()
    if (status) return route.fulfill({ status, json: { detail: '审批服务返回 ' + status } })
    return route.fulfill({ json: { accepted: true } })
  })
  await page.locator('.wa-intro strong').waitFor()
  await page.setViewportSize({ width: 1440, height: 840 })
  await project.evaluate(node => {
    node.style.width = '1150px'
    node.style.setProperty('--left', '48%')
    window.openCalls = 0
    window.open = () => { window.openCalls++; return null }
    window.sent = []
    const original = window.fetch
    window.fetch = (path, init) => {
      if (path !== '/api/write/projects/test/assistant') return original(path, init)
      window.sent.push(JSON.parse(init.body))
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          window.frame = value => {
            controller.enqueue(new TextEncoder().encode(JSON.stringify(value) + '\n'))
            if (value.done || value.error) controller.close()
          }
          window.frame({ delta: '正在核对正文' })
        },
      }), { headers: { 'content-type': 'application/x-ndjson' } }))
    }
  })
  if (realtime) {
    await btn('连接实时写作').click()
    await btn('确认连接').click()
    await btn('断开实时写作').waitFor()
  }
  const mode = value => project.evaluate((node, value) => node.dataset.mode = value, value)
  const frame = value => page.evaluate(value => window.frame(value), value)
  const display = prompt => frame({
    delta: '', blockedOn: prompt.kind === 'approval' ? 'permission' : 'question', prompt,
  })
  const send = async () => {
    await input.fill('修改文件')
    await input.press('Enter')
    await page.waitForFunction(() => window.sent.length === 1)
    const [body] = await page.evaluate(() => window.sent)
    assert.equal(body.conversationId, buildThread)
    assert.match(body.turnId, /^[0-9a-f-]{36}$/)
    return body.turnId
  }
  const check = async () => {
    assert.equal(await page.evaluate(() => window.openCalls), 0)
    assert.equal(await page.getByRole('link', { name: '打开 Orca' }).count(), 0)
    assert.equal(await page.evaluate(() => window.sent.length), 1)
    assert.deepEqual(live, realtime ? [{ connect: true }] : [])
    assert.deepEqual(errors, [])
  }
  const shot = async name => {
    if (process.env.YY_TEST_SHOTS) await page.locator('.ww-assistant').screenshot({ path: '.cache/wa-' + name + '.png' })
  }
  return { page, btn, input, approval, question, responses, failures, mode, frame, display, send, check, shot }
}

const compileApproval = {
  id: '56a121cd-87e1-4d79-ad7f-1301b6997bd4', kind: 'approval', title: '允许编译这篇论文吗？',
  toolName: 'shell', description: '检查当前主文件的编译结果。', detail: 'latexmk main.tex\n% <img src=x>',
  options: [
    { id: 'o1', label: '仅本次允许', intent: 'allow_once' },
    { id: 'o2', label: '始终允许', intent: 'allow_always' },
    { id: 'o3', label: '拒绝本次', intent: 'reject_once' },
  ],
}

test('普通模式在 YY 明确审批后回答问题，初稿与微调共用该轮，输入与队列保持独立', { timeout: 45000 }, async t => {
  const { page, btn, input, approval, question, responses, mode, frame, display, send, check, shot } =
    await promptFixture(t)
  const turnId = await send()
  const state = page.locator('.wa-state')
  // Older services can report a reason without enough data to offer actions.
  await frame({ delta: '', blockedOn: 'permission' })
  await state.filter({ hasText: '等待审批' }).waitFor()
  await check()
  assert.equal(await approval.getByRole('button').count(), 0)
  await frame({ delta: '', blockedOn: 'question' })
  await state.filter({ hasText: '等待回答' }).waitFor()
  assert.equal(await question.getByRole('button').count(), 0)
  await check()
  await display(compileApproval)
  await approval.getByText(compileApproval.title, { exact: true }).waitFor()
  assert.match(await approval.textContent(), /latexmk main\.tex/)
  assert.equal(await approval.locator('img, a').count(), 0)
  assert.doesNotMatch(await page.locator('.wa-log').innerText(), /正在核对正文/)
  await shot('approval-draft')
  await input.fill('下一条要求')
  await btn('加入队列').click()
  await input.fill('我正在输入的新草稿')
  assert.ok(await btn('Steer').isDisabled())
  await page.locator('.wa-queue-item').getByRole('button', { name: '编辑要求' }).click()
  await page.getByRole('textbox', { name: '编辑排队要求' }).fill('编辑后的下一条要求')
  await btn('保存修改').click()
  await mode('refine')
  await approval.waitFor()
  await shot('approval-refine')
  await approval.getByRole('button', { name: '始终允许', exact: true }).click()
  await approval.getByRole('button', { name: '确认始终允许' }).waitFor()
  await approval.getByRole('button', { name: '取消' }).click()
  assert.deepEqual(responses, [])
  const approve = approval.getByRole('button', { name: '仅本次允许' })
  const receipt = page.waitForResponse('**/api/write/projects/test/assistant/respond')
  await approve.click()
  await receipt
  await display(compileApproval)
  assert.ok(await approve.isDisabled())
  assert.deepEqual(responses, [{ method: 'POST', turnId, promptId: compileApproval.id, optionId: 'o1' }])
  const choices = {
    id: 'afae97cd-5fd2-4dfd-bd76-dff0987a9450', kind: 'question',
    questions: [
      { id: 'q1', header: '排版', question: '使用哪种布局？', multiSelect: false,
        options: [{ id: 'o1', label: '单栏' }, { id: 'o2', label: '双栏' }] },
      { id: 'q2', header: '校对', question: '需要校对哪些内容？', multiSelect: true,
        options: [{ id: 'o1', label: '公式' }, { id: 'o2', label: '措辞' }] },
    ],
  }
  await display(choices)
  await question.waitFor()
  assert.ok(await approval.isHidden())
  await question.getByRole('radio', { name: '双栏' }).check()
  assert.ok(await question.getByRole('button', { name: '提交回答' }).isDisabled())
  await question.getByRole('checkbox', { name: '公式' }).check()
  await question.getByRole('checkbox', { name: '措辞' }).check()
  await mode('draft')
  await display(choices)
  assert.ok(await question.getByRole('radio', { name: '双栏' }).isChecked())
  assert.ok(await question.getByRole('checkbox', { name: '公式' }).isChecked())
  assert.equal(responses.length, 1)
  await shot('answers-draft')

  // A question belongs to the running conversation. A different conversation
  // cannot see it or answer on its behalf, even with the same project and bot.
  const created = []
  await page.route('**/api/write/projects/test/conversations', route => {
    created.push(route.request().postDataJSON())
    return route.fulfill({ json: { id: 'f'.repeat(32), title: '新对话' } })
  })
  await btn('新对话').click()
  const background = page.locator('.wa-background:visible')
  await background.waitFor()
  assert.deepEqual(created, [{ botId: 'editor' }])
  assert.ok(await question.isHidden())
  assert.ok(await btn('提交回答').isHidden())
  assert.ok(await btn('继续队列').isHidden())
  assert.equal(await input.inputValue(), '')
  assert.doesNotMatch(await page.locator('.ww-assistant:visible').innerText(), /校对哪些内容|哪种布局|下一条要求/)
  await input.fill('另一个对话的草稿')
  await shot('background-question')
  await background.click()
  await question.waitFor()
  assert.ok(await question.getByRole('radio', { name: '双栏' }).isChecked())
  assert.ok(await question.getByRole('checkbox', { name: '公式' }).isChecked())
  assert.ok(await question.getByRole('checkbox', { name: '措辞' }).isChecked())
  assert.equal(await input.inputValue(), '我正在输入的新草稿')
  assert.equal(responses.length, 1)
  const reply = page.waitForResponse('**/api/write/projects/test/assistant/respond')
  await question.getByRole('button', { name: '提交回答' }).click()
  await reply
  assert.deepEqual(responses[1], {
    method: 'POST', turnId, promptId: choices.id, answers: [
      { questionId: 'q1', optionIds: ['o2'] },
      { questionId: 'q2', optionIds: ['o1', 'o2'] },
    ],
  })
  await frame({ delta: '继续', blockedOn: '' })
  await question.waitFor({ state: 'hidden' })
  assert.equal(await input.inputValue(), '我正在输入的新草稿')
  assert.ok(await btn('Steer').isEnabled())
  const row = page.locator('.wa-queue-item').filter({ hasText: '编辑后的下一条要求' })
  await row.getByRole('button', { name: '移出队列' }).click()
  await frame({ done: true, text: '完成验证', files: [], revision: 'v1' })
  await page.locator('.wa-log').getByText('完成验证').waitFor()
  assert.equal(await input.inputValue(), '我正在输入的新草稿')
  assert.equal(responses.length, 2)
  await check()
})

test('已连接实时写作时微调不显示插头或流式内容，仍可拒绝工具、回答问题并撤回改动', { timeout: 45000 }, async t => {
  const { page, btn, input, approval, question, responses, mode, frame, display, send, check, shot } =
    await promptFixture(t, true)
  await mode('refine')
  assert.ok(await btn('断开实时写作').isHidden())
  const undo = btn('撤回本次任务')
  await undo.waitFor()
  assert.ok(await undo.isDisabled())
  const turnId = await send()
  assert.equal(await page.evaluate(() => window.sent[0].mode), 'refine')
  await frame({tool:{id:'check',name:'shell',state:'running',input:'latexmk preview.tex'}})
  await display({ ...compileApproval, declineFeedback: true })
  await approval.waitFor()
  await approval.getByRole('textbox').fill('先校对文字')
  assert.ok(await undo.isVisible())
  assert.ok(await undo.isDisabled())
  assert.deepEqual(responses, [])
  const receipt = page.waitForResponse('**/api/write/projects/test/assistant/respond')
  await approval.getByRole('button', { name: '拒绝本次' }).click()
  await receipt
  assert.deepEqual(responses, [{ method: 'POST', turnId, promptId: compileApproval.id, optionId: 'o3', feedback: '先校对文字' }])
  const custom = {
    id: 'aa6430e7-722b-4178-995a-3d3799a12767', kind: 'question',
    questions: [
      { id: 'q1', question: '要修改论文的哪个部分？', multiSelect: false, freeText: true,
        options: [{ id: 'o1', label: '摘要' }] },
      { id: 'q2', question: '需要什么风格？', multiSelect: false, freeText: true, options: [] },
    ],
  }
  await display(custom)
  const submit = question.getByRole('button', { name: '提交回答' })
  await submit.waitFor()
  const section = question.getByRole('textbox', { name: '要修改论文的哪个部分？' })
  const tone = question.getByRole('textbox', { name: '需要什么风格？' })
  await section.fill('实验结果')
  assert.ok(await submit.isDisabled())
  await section.press('Tab')
  assert.ok(await tone.evaluate(node => node === document.activeElement))
  await tone.fill('简洁')
  assert.ok(await tone.evaluate(node => {
    const { left, bottom } = node.getBoundingClientRect()
    return document.elementFromPoint(left + 10, bottom - 4) === node
  }), 'the answer field must not be hidden behind the submit button')
  await shot('answers-focused')
  await mode('draft')
  await btn('断开实时写作').waitFor()
  assert.doesNotMatch(await page.locator('.wa-log:visible').innerText(), /正在核对正文|latexmk preview/)
  assert.equal(await page.locator('.wa-tool:visible').count(), 0)
  await mode('refine')
  assert.ok(await btn('断开实时写作').isHidden())
  assert.equal(await page.locator('.wa-working:visible').count(), 0)
  assert.ok(await question.getByRole('radio', { name: '其他' }).isChecked())
  assert.equal(responses.length, 1)
  await shot('answers-refine')
  const reply = page.waitForResponse('**/api/write/projects/test/assistant/respond')
  await submit.click()
  await reply
  assert.deepEqual(responses[1], {
    method: 'POST', turnId, promptId: custom.id, answers: [
      { questionId: 'q1', optionIds: [], other: '实验结果' },
      { questionId: 'q2', optionIds: [], other: '简洁' },
    ],
  })
  await frame({ delta: '', blockedOn: '' })
  await question.waitFor({ state: 'hidden' })
  await input.fill('尚未发送的草稿')
  await frame({ done: true, text: '已修改实验结果', files: ['main.tex'], before: 'baseline-1', revision: 'v2',
    changes: [{ path: 'main.tex', kind: 'file', added: 1, removed: 2 }] })
  await undo.and(page.locator(':enabled')).waitFor()
  const action = await undo.boundingBox()
  assert.ok(action.y + action.height <= (await input.boundingBox()).y)
  await shot('undo-refine')
  await undo.click()
  const dialog = page.getByRole('dialog', { name: '撤销本次任务' })
  await dialog.getByRole('button', { name: '取消' }).click()
  assert.equal(await page.evaluate(() => window.undo), undefined)
  await mode('draft')
  await page.getByRole('log').getByText('已修改实验结果').waitFor()
  assert.ok(await undo.isHidden())
  assert.ok(await btn('撤销').isVisible())
  await mode('refine')
  await undo.click()
  await dialog.getByRole('button', { name: '确认撤销' }).click()
  await undo.and(page.locator(':disabled')).waitFor()
  assert.deepEqual(await page.evaluate(() => window.undo), ['baseline-1', 'v2'])
  assert.equal(await input.inputValue(), '尚未发送的草稿')
  assert.equal(responses.length, 2)
  await check()
})

test('窄屏微调支持用键盘逐题回答，长内容滚动时输入与提交按钮互不遮挡', { timeout: 30000 }, async t => {
  const { page, question, responses, mode, frame, display, send, check, shot } = await promptFixture(t)
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.setViewportSize({ width: 320, height: 640 })
  await page.locator('.ww-project').evaluate(node => node.style.width = '320px')
  await mode('refine')
  const turnId = await send()
  const promptId = '7df3b0e8-f2c9-4675-a31c-355d0465832e'
  await display({ id: promptId, kind: 'question', questions: [
    { id: 'q1', question: '请选择要保留的内容', multiSelect: false, options: [
      { id: 'o1', label: '保留现有实验描述', preview: '论文的实验记录与基线对比。\n'.repeat(20) },
    ] },
    { id: 'q2', question: '请补充写作要求', multiSelect: false, options: [], freeText: true },
  ] })
  const choice = question.getByRole('radio')
  const field = question.getByRole('textbox')
  const submit = question.getByRole('button', { name: '提交回答' })
  await choice.press('Space')
  await page.keyboard.press('Tab')
  // Edge can include the scrollable preview in its tab order.
  if (await question.locator('pre:focus').count()) await page.keyboard.press('Tab')
  assert.ok(await field.evaluate(node => document.activeElement === node))
  const text = '按消融实验、误差分析和局限性三个方面总结结果。'.repeat(8)
  await page.keyboard.insertText(text)
  await page.keyboard.press('End')
  assert.ok(await field.evaluate(node => {
    const rect = node.getBoundingClientRect()
    const area = node.closest('.wa-prompt-body')
    return area.scrollHeight > area.clientHeight && area.scrollTop > 0 &&
      area.scrollWidth <= area.clientWidth && document.elementFromPoint(rect.left + 10, rect.bottom - 4) === node
  }), 'the focused final answer must remain reachable after scrolling')
  const box = await field.boundingBox()
  assert.ok(box.y + box.height <= (await submit.boundingBox()).y)
  assert.ok(await submit.evaluate(node => {
    const rect = node.getBoundingClientRect()
    return document.elementFromPoint(rect.left + 10, rect.bottom - 4) === node
  }), 'the submit action stays visible alongside the focused field')
  await page.keyboard.press('Tab')
  assert.ok(await submit.evaluate(node => document.activeElement === node))
  await shot('answers-narrow')
  assert.deepEqual(responses, [])
  const receipt = page.waitForResponse('**/api/write/projects/test/assistant/respond')
  await page.keyboard.press('Enter')
  await receipt
  assert.deepEqual(responses, [{ method: 'POST', turnId, promptId,
    answers: [{ questionId: 'q1', optionIds: ['o1'] }, { questionId: 'q2', optionIds: [], other: text }] }])
  await frame({ done: true, text: '完成', files: [], revision: 'v1' })
  await question.waitFor({ state: 'hidden' })
  await check()
})

test('审批结果未知或请求已过期时不重发，收到新请求才允许再次操作', { timeout: 30000 }, async t => {
  const { approval, responses, failures, frame, display, send, check } = await promptFixture(t)
  const turnId = await send()
  const decline = approval.getByRole('button', { name: '拒绝本次' })
  failures.push(503, 409)
  for (const [id, hint] of [
    [compileApproval.id, '未确认提交结果'],
    ['7850a7d1-c791-4979-beed-950b9c539829', '审批服务返回 409'],
  ]) {
    const request = { ...compileApproval, id, title: id === compileApproval.id ? '第一次编译' : '另一次编译' }
    await display(request)
    await approval.getByText(request.title).waitFor()
    await decline.click()
    await approval.getByText(hint, { exact: false }).waitFor()
    await display(request)
    assert.ok(await decline.isDisabled())
    assert.deepEqual(responses.at(-1), { method: 'POST', turnId, promptId: id, optionId: 'o3' })
  }
  await frame({ error: '本轮已停止' })
  await approval.waitFor({ state: 'hidden' })
  assert.equal(responses.length, 2)
  await check()
})

test('上次未同步答复只凭本项目原会话找回，未发新请求或改写用户草稿', {timeout:30000}, async t=>{
  let recovered = false
  const calls = []
  const routeProjects = async route=>{
    const req = route.request()
    const url = new URL(req.url())
    if (url.pathname.endsWith('/messages')) return route.fulfill({json:recovered
      ? [{role:'user',text:'检查',files:[]},{role:'assistant',text:'**验证通过**',files:[]}] : []})
    if (url.pathname.endsWith('/assistant/previous')) {
      calls.push(Object.fromEntries(url.searchParams))
      return route.fulfill({json:{available:!recovered}})
    }
    if (url.pathname.endsWith('/assistant/recover-previous')) {
      calls.push(req.postDataJSON())
      recovered = true
      return route.fulfill({json:{recovered:true}})
    }
    return route.fallback()
  }
  const {page,btn,errors,messages} = await assistantFixture(t,true,{routeProjects,buildFeedback:true})
  const key = {botId:'editor',conversationId:buildThread}
  await btn('找回答复').waitFor()
  assert.deepEqual(calls,[key])
  const input = page.locator('.wa-compose textarea')
  await input.fill('未发送的新草稿')
  await btn('找回答复').click()
  await page.locator('.wa-markdown').getByText('验证通过').waitFor()
  await btn('找回答复').waitFor({state:'hidden'})
  assert.deepEqual(calls.slice(0,2),[key,key])
  assert.equal(await input.inputValue(),'未发送的新草稿')
  assert.deepEqual(messages,[])
  assert.deepEqual(errors,[])
})

test('普通模式只显示等待提示，主动连上插头后下轮展示工具过程和最终 Markdown、逐文件差异', {timeout:45000}, async t=>{
  const {page,btn,errors} = await assistantFixture(t,true,{buildFeedback:true})
  await page.locator('.wa-intro strong').waitFor()
  const connections = []
  await page.route('**/api/write/assistant/live', route=>{
    connections.push(route.request().postDataJSON())
    return route.fulfill({json:{connected:true,pendingDisconnect:false}})
  })
  const diffs = []
  await page.route('**/api/write/projects/test/diff?*', route=>{
    diffs.push(Object.fromEntries(new URL(route.request().url()).searchParams))
    return route.fulfill({json:[{path:'main.tex',kind:'file',added:1,removed:1,
      diff:'--- a/main.tex\n+++ b/main.tex\n@@ -10 +10 @@\n-old\n+修正内容'}]})
  })
  await page.evaluate(()=>{
    const fetch = window.fetch
    window.sent = 0
    window.fetch = (path,init)=>{
      if (!path.endsWith('/test/assistant')) return fetch(path,init)
      window.sent++
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          window.frame = value => controller.enqueue(new TextEncoder().encode(JSON.stringify(value)+'\n'))
          window.frame({delta:'暂时回答'})
          window.frame({tool:{id:'first',name:'shell',state:'running',input:'latexmk main.tex'}})
        },
      }),{headers:{'Content-Type':'application/x-ndjson'}}))
    }
  })
  const send = async text=>{
    await page.locator('.wa-compose textarea').fill(text)
    await btn('发送写作要求').click()
    await page.locator('.wa-working .wa-spinner').waitFor()
  }
  const frame = value=>page.evaluate(v=>window.frame(v),value)
  await send('检查论文')
  assert.equal(await page.locator('.wa-tool').count(),0)
  assert.doesNotMatch(await page.locator('.wa-log').innerText(),/暂时回答|latexmk/)
  assert.deepEqual(connections,[])
  if (process.env.YY_TEST_SHOTS) await page.locator('.ww-assistant').screenshot({path:'.cache/wa-normal.png'})
  await btn('连接实时反馈').click()
  await btn('确认连接').click()
  await page.getByText('下一轮将显示实时反馈').waitFor()
  assert.deepEqual(connections,[{connect:true}])
  await frame({delta:'此轮仍然隐藏'})
  await frame({done:true,text:'第一轮结论',files:[],revision:'v1',live:{connected:true,pendingDisconnect:false}})
  await page.getByText('第一轮结论').waitFor()
  assert.doesNotMatch(await page.locator('.wa-log').innerText(),/暂时回答|此轮仍然隐藏/)
  assert.equal(await page.evaluate(()=>window.sent),1)
  await send('请重新编译并修复错误')
  await page.locator('.wa-tool[data-state=running] summary').click()
  await frame({tool:{id:'first',name:'shell',state:'done',output:'<img src=x>\nOutput written on main.pdf'}})
  await frame({delta:'暂时回答，编译中',snapshot:true})
  await page.getByText('暂时回答，编译中',{exact:true}).waitFor()
  await page.locator('.wa-tool[data-state=done] pre').filter({hasText:'Output written'}).waitFor()
  assert.equal(await page.locator('.wa-tool').count(),1)
  assert.equal(await page.locator('.wa-tool img').count(),0)
  if (process.env.YY_TEST_SHOTS) await page.locator('.ww-assistant').screenshot({path:'.cache/wa-tools.png'})
  await page.locator('.wa-tool summary').click()
  await page.locator('.wa-tool-excerpt').filter({hasText:'<img src=x>'}).waitFor()
  const answer = '**已修复编译错误，重新编译验证通过。**\n\n主文件 `main.tex` 的导言区已更新。\n\n|验证项目|结果|\n|---|---|\n|编译错误|0|\n|PDF|已成功生成，共 13 页|\n\n[查看编译后的 PDF](.yy-build/main.pdf) · [查看编译日志](file:///D:/test/main.log)\n\n[外部链接](https://invalid.invalid/main.pdf)![外部图片](https://invalid.invalid/image.png)'
  await frame({done:true,text:answer,files:['main.tex'],before:'v1',revision:'v2',
    changes:[{path:'main.tex',kind:'file',added:1,removed:1}],assistantMessage:{id:'a',createdAt:'2026-12-16T18:49:00Z'}})
  const last = page.locator('.wa-message').last()
  await last.locator('table').getByText('编译错误').waitFor()
  assert.equal(await last.locator('code').textContent(),'main.tex')
  assert.equal(await last.locator('img, a, .wa-spinner').count(),0)
  assert.equal(await last.locator('.wa-build-link').count(),2)
  await btn('查看编译后的 PDF').click()
  assert.deepEqual(await page.evaluate(()=>window.shownBuild),['pdf','v2'])
  await btn('查看编译日志').click()
  assert.deepEqual(await page.evaluate(()=>window.shownBuild),['log','v2'])
  assert.equal(await last.locator('.wa-tools').getAttribute('open'),null)
  assert.doesNotMatch(await last.innerText(),/暂时回答/)
  assert.equal(await last.locator('.wa-message-tools + .wa-diff-card').count(),1)
  await page.mouse.move(650,20)
  if (process.env.YY_TEST_SHOTS) await page.locator('.wa-message').last().screenshot({path:'.cache/wa-final.png'})
  await page.evaluate(()=>Object.defineProperty(navigator.clipboard,'writeText',{value:text=>window.copied=text}))
  await last.getByRole('button',{name:'复制',exact:true}).click()
  await page.waitForFunction(value=>window.copied===value,answer)
  assert.deepEqual(diffs,[])
  await last.locator('.wd-file summary').click()
  await last.locator('.wd-insert').getByText('修正内容').waitFor()
  assert.deepEqual(diffs,[{fromRevision:'v1',toRevision:'v2',path:'main.tex',kind:'file'}])
  assert.deepEqual(errors,[])
})

test('小编自主编译和修复，无论是否修改仅发一轮，按本次任务精确查看和撤销', {timeout:45000}, async t => {
  const {page,btn,errors,messages,replies} = await assistantFixture(t,true,{buildFeedback:true})
  const input = page.getByRole('textbox',{name:'输入写作要求'})
  const url = '**/api/write/projects/test/assistant'
  const fix = {revision:'v1', repairId:'d'.repeat(32),log:'模拟编译日志'}
  const frame = {done:true,text:'已修复',files:['main.tex','fig.tex'],counts:{added:10,removed:5},
    changes:[{path:'main.tex',added:7,removed:4},{path:'fig.tex',added:3,removed:1}],
    before:'hidden-baseline',revision:'v8',compile:'compile'}
  await page.locator('.wa-intro strong').waitFor()
  await page.getByText(/直接编辑和编译论文/).waitFor()
  replies.push(frame)
  await page.evaluate(data=>window.component.fix(data),fix)
  await btn('查看更改').waitFor()
  await page.waitForFunction(()=>!window.component.busy())
  assert.equal(messages.length,1)
  assert.equal(messages[0].engine,'xelatex')
  assert.equal(messages[0].repairId,fix.repairId)
  assert.equal(messages[0].conversationId,buildThread)
  assert.match(messages[0].turnId,/^[0-9a-f-]{36}$/)
  assert.doesNotMatch(JSON.stringify(messages),/模拟编译日志/)
  assert.deepEqual(await page.evaluate(()=>window.changes),[[frame.files,frame.before,frame.revision]])
  assert.equal(await page.locator('.wa-added').innerText(),'+10')
  assert.equal(await page.locator('.wa-removed').innerText(),'−5')
  await btn('查看更改').click()
  assert.deepEqual(await page.evaluate(()=>window.diff),[frame.before,frame.revision])
  await btn('撤销').click()
  await btn('取消').click()
  assert.equal(await page.evaluate(()=>window.undo),undefined)
  await btn('撤销').click()
  await btn('确认撤销').click()
  assert.deepEqual(await page.evaluate(()=>window.undo),[frame.before,frame.revision])
  await btn('撤销').waitFor({state:'hidden'})
  const unchanged = {done:true,text:'编译通过',files:[],revision:'v8'}
  replies.push(unchanged)
  await page.evaluate(data=>window.component.fix(data),fix)
  await page.getByText('编译通过',{exact:true}).waitFor()
  assert.equal(messages.length,2)
  assert.equal(messages[1].revision,'v8')
  assert.equal(messages[1].repairId,undefined,'do not attach stale diagnostics')
  assert.notEqual(messages[0].turnId,messages[1].turnId)
  assert.deepEqual(await page.evaluate(()=>window.builds),[])
  const gate = Promise.withResolvers()
  const stops = []
  await page.route(url+'/stop',route=>{
    stops.push(route.request().postDataJSON())
    return route.fulfill({json:{stopped:true}})
  })
  replies.push(gate.promise)
  await input.fill('修复错误')
  const sent = page.waitForRequest(url)
  await btn('发送写作要求').click()
  await sent
  try {
    const acknowledged = page.waitForResponse(url+'/stop')
    await btn('停止生成').click()
    await acknowledged
  } finally {
    gate.resolve({done:true,text:'迟到的修复结果',files:['main.tex'],changes:[{path:'main.tex',added:1,removed:0}],revision:'v9'})
  }
  await page.waitForFunction(()=>!window.component.busy())
  assert.equal(messages.length,3)
  assert.deepEqual(stops,[{turnId:messages[2].turnId}])
  replies.push({error:'编译遇到问题',files:['result.tex'],before:'v9',revision:'v10',counts:{added:3,removed:0}})
  await input.fill('整理注释')
  await btn('发送写作要求').click()
  await page.getByText('result.tex',{exact:true}).waitFor()
  assert.equal(await input.inputValue(),'','terminal failures with edits must not invite duplicate sends')
  await btn('查看更改').last().click()
  assert.deepEqual(await page.evaluate(()=>window.diff),['v9','v10'])
  assert.deepEqual(await page.evaluate(()=>window.builds),[])
  assert.deepEqual(errors,[])
})

test('普通模式点击等待状态不打开 Orca，微调在输入框上方展示当前问题和队列并保留草稿', {timeout:45000}, async t=>{
  const {page,btn,errors,messages,held} = await assistantFixture(t,true)
  // 让旋转图标的点击区域保持稳定，仍由浏览器执行真实点击。
  await page.emulateMedia({reducedMotion:'reduce'})
  await page.evaluate(()=>{
    window.openCalls = 0
    window.open = ()=>{ window.openCalls++; return null }
  })
  await page.locator('.wa-intro strong').waitFor()
  const input = page.locator('.wa-compose textarea')
  const send = async text=>{ await input.fill(text); await input.press('Enter') }
  await send('上一条要求')
  await page.locator('.wa-diff-card').waitFor()
  const hold = Promise.withResolvers()
  t.after(()=>hold.resolve())
  held.set('本轮要求',hold.promise)
  await send('本轮要求')
  const status = page.locator('.wa-working[role=status]')
  await status.waitFor()
  await send('下一轮')
  await input.fill('未提交的草稿')
  await page.locator('.wa-queue-item').waitFor()
  assert.equal(await status.locator('button, a').count(),1)
  assert.equal(await status.getByRole('button',{name:'连接实时反馈'}).count(),1)
  await status.locator('.wa-spinner').click()
  await status.getByText('正在等待最终答复…').click()
  await page.getByText('上一条要求',{exact:true}).waitFor()
  await page.getByText('测试回复',{exact:true}).waitFor()
  await page.locator('.wa-diff-card').waitFor()
  await btn('连接实时反馈').waitFor()
  await page.getByText('正在等待最终答复…').waitFor()
  assert.equal(await input.inputValue(),'未提交的草稿')
  assert.equal(await page.locator('.wa-queue-item').count(),1)
  await page.locator('.ww-project').evaluate(el=>el.dataset.mode='refine')
  const current = page.locator('.wa-current:visible')
  await current.locator('.wa-spinner').click()
  assert.match(await current.innerText(),/本轮要求/)
  const compose = page.locator('.wa-compose:visible')
  const pending = page.locator('.wa-pending:visible')
  assert.equal(await compose.locator('.wa-current,.wa-pending').count(),0)
  for (const node of [current,pending]) {
    const bounds = await node.boundingBox()
    assert.ok(bounds.y + bounds.height <= (await compose.boundingBox()).y)
  }
  assert.match(await pending.innerText(),/下一轮/)
  assert.equal(await input.inputValue(),'未提交的草稿')
  assert.ok(await btn('连接实时写作').isHidden())
  assert.ok(await status.isHidden())
  assert.equal(await page.evaluate(()=>window.openCalls),0)
  if (process.env.YY_TEST_SHOTS) await page.locator('.ww-assistant').screenshot({path:'.cache/wa-current-refine.png'})
  await page.locator('.ww-project').evaluate(el=>el.dataset.mode='draft')
  await btn('连接实时写作').waitFor()
  assert.ok(await current.isHidden())
  hold.resolve({done:true,text:'本轮最终答复',files:[],revision:'v2'})
  await page.getByText('本轮最终答复').waitFor()
  await page.waitForFunction(()=>!window.component.busy())
  assert.deepEqual(messages.map(m=>m.instruction),['上一条要求','本轮要求','下一轮'])
  assert.equal(await input.inputValue(),'未提交的草稿')
  assert.equal(await status.count(),0)
  assert.equal(await page.evaluate(()=>window.openCalls),0)
  assert.deepEqual(errors,[])
})

test('小编发送即清空，队列按最新版本串行执行，Steer 只提交给当前轮，异常时保留草稿并暂停', {timeout:45000}, async t => {
  const {page,btn,errors,messages,held} = await assistantFixture(t,true)
  const input = page.getByRole('textbox',{name:'输入写作要求'})
  const row = text => page.locator('.wa-queue-item').filter({hasText:text})
  const sent = () => messages.map(m=>m.instruction)
  const url = '**/api/write/projects/test/assistant'
  const steers = [], stops = []
  const acknowledgement = Promise.withResolvers()
  await page.route(url+'/steer', async route => {
    const body = route.request().postDataJSON()
    steers.push(body)
    await acknowledgement.promise
    return body.instruction === '追加失败'
      ? route.fulfill({status:409,json:{detail:'当前轮已结束'}})
      : route.fulfill({json:{accepted:true}})
  })
  await page.route(url+'/stop', route => {
    stops.push(route.request().postDataJSON())
    return route.fulfill({json:{stopped:true}})
  })

  // Keep the original response pending while exercising the next input.
  async function start(text) {
    const gate = Promise.withResolvers()
    held.set(text,gate.promise)
    await input.fill(text)
    const request = page.waitForRequest(url)
    await btn('发送写作要求').click()
    await request
    assert.equal(await input.inputValue(),'')
    assert.ok(await input.isEditable())
    await btn('停止生成').waitFor()
    return gate.resolve
  }
  async function enqueue(text, click = false) {
    await input.fill(text)
    if (click) await btn('加入队列').click()
    else await input.press('Enter')
    await row(text).waitFor()
    assert.equal(await input.inputValue(),'')
  }
  const idle = () => page.waitForFunction(()=>!window.component.busy())
  await page.locator('.wa-intro strong').waitFor()
  await page.evaluate(()=>window.component.quote({text:'仅首轮引用',path:'main.tex',line:1,endLine:1}))
  const finish = await start('初稿')
  assert.equal(await page.locator('.wa-quote').isVisible(),false)
  await enqueue('校对')
  await enqueue('改用中文',true)
  await enqueue('删除此项')
  await row('删除此项').getByRole('button',{name:'移出队列'}).click()
  await row('删除此项').waitFor({state:'detached'})
  await enqueue('润色')
  await input.fill('还没写完的草稿')
  if (process.env.YY_TEST_SHOTS) await page.locator('.ww-assistant').screenshot({path:'.cache/wa-queue.png'})
  const supplement = page.waitForRequest(url+'/steer')
  await row('改用中文').getByRole('button',{name:'Steer'}).click()
  await supplement
  // A terminal frame can arrive before the matching Steer acknowledgement.
  // The queue must not dispatch the supplement as a fresh turn in that gap.
  finish()
  await page.waitForFunction(()=>window.changes.length===1)
  assert.ok(await page.evaluate(()=>window.component.busy()))
  assert.deepEqual(sent(),['初稿'])
  assert.match(messages[0].turnId,/^[0-9a-f-]{36}$/)
  assert.deepEqual(steers,[{turnId:messages[0].turnId,instruction:'改用中文'}])
  acknowledgement.resolve()
  await row('改用中文').waitFor({state:'detached'})
  await page.locator('.wa-user').filter({hasText:'改用中文'}).waitFor()
  await page.waitForFunction(()=>window.changes.length===3 && !window.component.busy())
  assert.deepEqual(sent(),['初稿','校对','润色'])
  assert.deepEqual(messages.map(m=>m.revision),['v1','v2','v3'])
  assert.equal(new Set(messages.map(m=>m.turnId)).size,3)
  assert.deepEqual(messages.map(m=>m.reference?.text),['仅首轮引用',undefined,undefined])
  assert.equal(await input.inputValue(),'还没写完的草稿')

  await page.locator('.ww-project').evaluate(node=>node.dataset.mode='refine')
  const stopped = await start('需要停止')
  await enqueue('停止后继续')
  await input.fill('保留草稿')
  if (process.env.YY_TEST_SHOTS) await page.locator('.ww-assistant').screenshot({path:'.cache/wa-queue-refine.png'})
  const stopReply = page.waitForResponse(url+'/stop')
  await btn('停止生成').click()
  await stopReply
  assert.deepEqual(stops,[{turnId:messages[3].turnId}])
  stopped({error:'已停止'})
  await idle()
  await btn('继续队列').waitFor()
  assert.equal(messages.length,4)
  assert.equal(await input.inputValue(),'保留草稿')
  await btn('恢复草稿').click()
  assert.equal(await input.inputValue(),'需要停止')
  await btn('继续队列').click()
  await page.waitForFunction(()=>window.changes.length===4 && !window.component.busy())
  assert.equal(messages[4].instruction,'停止后继续')
  assert.equal(messages[4].mode,'refine')
  assert.equal(await input.inputValue(),'需要停止')

  const rejected = await start('不支持中途追加')
  await enqueue('追加失败')
  await row('追加失败').getByRole('button',{name:'Steer'}).click()
  await page.getByText('当前轮已结束',{exact:false}).first().waitFor()
  rejected()
  await idle()
  await btn('继续队列').waitFor()
  assert.equal(messages.length,6)
  assert.deepEqual(steers[1],{turnId:messages[5].turnId,instruction:'追加失败'})
  await row('追加失败').getByRole('button',{name:'移出队列'}).click()

  const fail = await start('模拟写作失败')
  await enqueue('等待核对')
  fail({error:'回复中断'})
  await idle()
  await btn('继续队列').waitFor()
  assert.equal(messages.length,7)
  assert.equal(await input.inputValue(),'')
  assert.ok(await row('等待核对').isVisible())
  await btn('继续队列').click()
  await page.waitForFunction(()=>window.changes.length===6 && !window.component.busy())
  assert.deepEqual(sent().slice(6),['模拟写作失败','等待核对'])
  assert.equal(await input.inputValue(),'')
  assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)),/初稿|等待核对|保留草稿/)
  assert.deepEqual(errors,[])
})

test('YY 请求报错不回填或覆盖下一条草稿，准备失败只提供手动恢复', {timeout:30000}, async t=>{
  const {page,btn,errors} = await assistantFixture(t,true)
  const input = page.getByRole('textbox',{name:'输入写作要求'})
  const gate = Promise.withResolvers()
  const url = '**/api/write/projects/test/assistant'
  const sent = []
  const turns = [], recovered = []
  await page.route(url+'/recover', route=>{
    recovered.push(route.request().postDataJSON())
    return route.fulfill({status:409,json:{detail:'写作服务暂时不可用，未重新发送。'}})
  })
  await page.route(url,async route=>{
    turns.push(route.request().postDataJSON())
    sent.push(route.request().postDataJSON().instruction)
    await gate.promise
    return route.fulfill({status:503,json:{detail:'写作服务暂时不可用'}})
  })
  await page.locator('.wa-intro strong').waitFor()
  await input.fill('上一条要求')
  const requested = page.waitForRequest(url)
  await input.press('Enter')
  await requested
  await input.fill('正在输入的新要求')
  await page.evaluate(()=>window.component.quote({text:'新引用',path:'main.tex',line:3,endLine:3}))
  gate.resolve()
  await page.locator('.wa-log').getByText('写作服务暂时不可用，未重新发送。').waitFor()
  await page.waitForFunction(()=>!window.component.busy())
  assert.equal(await input.inputValue(),'正在输入的新要求')
  assert.equal(await page.locator('.wa-quote span').innerText(),'新引用')
  assert.equal(await btn('恢复草稿').count(),0)
  await input.press('Enter')
  await page.waitForFunction(()=>!window.component.busy() && document.querySelectorAll('.wa-user').length===2)
  assert.equal(await input.inputValue(),'')
  assert.ok(await page.locator('.wa-quote').isHidden())
  assert.equal(await page.evaluate(()=>window.component.hasDraft()),false)
  await page.evaluate(()=>Object.defineProperty(window,'enabled',{get(){throw Error('请检查技能配置')}}))
  await input.fill('准备阶段尚未发送')
  await input.press('Enter')
  await btn('恢复草稿').waitFor()
  assert.equal(await input.inputValue(),'')
  await btn('恢复草稿').click()
  assert.equal(await input.inputValue(),'准备阶段尚未发送')
  assert.deepEqual(sent,['上一条要求','正在输入的新要求'])
  assert.deepEqual(recovered,turns)
  assert.notEqual(turns[0].turnId,turns[1].turnId)
  assert.deepEqual(errors,[])
})

test('排队项可改写、取消编辑或取消发送，编辑期间保留顺序、引用与新草稿', {timeout:45000}, async t => {
  const {page,btn,errors,messages,held} = await assistantFixture(t,true)
  const input = page.getByRole('textbox',{name:'输入写作要求'})
  const field = page.getByRole('textbox',{name:'编辑排队要求'})
  const row = text => page.locator('.wa-queue-item').filter({hasText:text})
  const edit = text => row(text).getByRole('button',{name:'编辑要求'}).click()
  const gate = Promise.withResolvers()
  held.set('先审阅',gate.promise)
  await page.locator('.wa-intro strong').waitFor()
  await input.fill('先审阅')
  await input.press('Enter')
  await btn('停止生成').waitFor()
  await page.evaluate(()=>window.component.quote({text:'排队项的引用',path:'main.tex',line:2,endLine:2}))
  for (const text of ['改摘要','不需要了','查公式']) {
    await input.fill(text)
    await input.press('Enter')
    await row(text).waitFor()
  }
  await input.fill('下一条草稿')
  await edit('查公式')
  await field.fill('放弃的修改')
  await btn('取消编辑').click()
  await row('查公式').waitFor()
  await edit('不需要了')
  await page.locator('.wa-editing').getByRole('button',{name:'移出队列'}).click()
  assert.equal(await field.count(),0)
  assert.ok(await row('改摘要').getByRole('button',{name:'Steer'}).isDisabled())
  await edit('改摘要')
  assert.equal(await field.inputValue(),'改摘要')
  await field.fill('  ')
  assert.ok(await btn('保存修改').isDisabled())
  await field.fill('把摘要缩短到 150 字')
  gate.resolve()
  await page.getByText(/等待编辑完成/).waitFor()
  assert.equal(await field.inputValue(),'把摘要缩短到 150 字')
  assert.equal(await input.inputValue(),'下一条草稿')
  assert.equal(messages.length,1)
  if (process.env.YY_TEST_SHOTS) await page.locator('.ww-assistant').screenshot({path:'.cache/wa-queue-edit.png'})
  await btn('保存修改').click()
  await page.waitForFunction(()=>window.changes.length===3 && !window.component.busy())
  assert.deepEqual(messages.map(m=>m.instruction),['先审阅','把摘要缩短到 150 字','查公式'])
  assert.deepEqual(messages.map(m=>m.reference?.text),[undefined,'排队项的引用',undefined])
  assert.equal(await input.inputValue(),'下一条草稿')
  assert.deepEqual(errors,[])
})
