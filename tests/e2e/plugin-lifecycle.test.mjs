import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build } from 'vite'

test('插件开关联动独立后台，保护原页面和共享 Orca', {
  timeout: 75000,
}, async t => {
  // Serve the actual shell and plugins entirely from memory. No running YY,
  // Python service, Orca account, pairing or local library participates.
  const { output } = await build({
    root: fileURLToPath(new URL('../../frontend/', import.meta.url)),
    configFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, minify: false },
  })
  const files = new Map(output.map(file => ['/' + file.fileName, file]))
  const mime = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png' }
  const origin = 'http://127.0.0.1:5173'
  const browser = await chromium.launch({
    executablePath: process.env.YY_TEST_CHROMIUM || undefined,
    ignoreDefaultArgs: ['--hide-scrollbars'],
  })
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: {width: 320, height: 600}, colorScheme: 'dark', serviceWorkers: 'block' })
  const page = await context.newPage()
  await returningUser(page)
  page.setDefaultTimeout(9000)
  const addresses = { read: '127.0.0.1:6770', write: '127.0.0.1:6771', note: '127.0.0.1:6772', skills: '127.0.0.1:6773' }
  const states = {
    read: { state: 'running', address: addresses.read, busy: false, live: false },
    write: { state: 'idle', busy: false, live: false },
    note: { state: 'idle', busy: false, live: false },
    skills: { state: 'idle', busy: false, live: false },
  }
  const project = {id: 'test', kind: 'project', name: '论文初稿', main: 'main.tex', parentId: null,
    favorite: false, deleted: false, revision: 'r1', modified: new Date().toISOString()}
  const orca = {available: true, running: true, supported: true, installed: true, operation: null, canStop: false}
  const calls = [], orcaCalls = [], errors = []
  const restart = Promise.withResolvers()
  t.after(() => restart.resolve())
  let reject = '', frames = 0, noteFrames = 0
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url())
    const json = (data, status = 200) => route.fulfill({ status, json: data })
    if (req.method() === 'GET' && url.href === 'http://127.0.0.1:6768/web-index.html') {
      frames++
      return route.fulfill({contentType: 'text/html', body: '<textarea></textarea>'})
    }
    if (req.method() === 'GET' && url.href === 'http://' + addresses.note + '/' &&
        req.resourceType() === 'document' && states.note.state === 'running') {
      noteFrames++
      return route.fulfill({contentType: 'text/html', body: `
        <textarea aria-label="NoteDiscovery"></textarea><button>Save</button>
        <script>
          let saved = true
          document.querySelector('textarea').oninput = () => { saved = false }
          document.querySelector('button').onclick = () => { saved = true }
          window.onmessage = event => {
            if (event.origin === '${origin}' && event.source === parent && event.data.type === 'yy:note:can-stop') {
              event.ports[0].postMessage({saved})
            }
          }
        </script>`})
    }
    if (url.origin === origin) {
      const name = /^\/api\/yy\/services\/(read|write|note|skills)$/.exec(url.pathname)?.[1]
      if (name && req.method() === 'GET') return json(states[name])
      if (name && req.method() === 'POST') {
        const body = req.postDataJSON(), current = states[name]
        calls.push([name, body])
        if (req.headers().origin !== origin || req.headers()['x-yy-action'] !== '1') errors.push('missing same-origin guard')
        if (!req.headers()['content-type']?.startsWith('application/json')) errors.push('missing JSON content type')
        if (reject) {
          if (body.action === 'start') {
            current.state = 'error'
            delete current.address
          }
          return json({...current, detail: reject}, body.action === 'start' ? 503 : 409)
        }
        delete current.address
        if (body.action === 'restart') {
          current.state = 'restarting'
          await restart.promise
        }
        current.state = body.action === 'stop' ? 'stopped' : 'running'
        if (current.state === 'running') current.address = addresses[name]
        current.live = false
        return json(current)
      }
      if (req.method() === 'POST' && ['/api/orca/start', '/api/orca/stop'].includes(url.pathname)) {
        orcaCalls.push([url.pathname, req.headers()['x-yy-instance'], req.headers()['x-yy-action']])
        const running = url.pathname.endsWith('/start')
        Object.assign(orca, { available: running, running, canStop: running, ownedBySession: running,
          instanceId: running ? 'new-instance' : undefined })
        return json({ok: true}, 202)
      }
      if (req.method() === 'GET') {
        if (url.pathname.startsWith('/api/skills/')) {
          Object.assign(states.skills, {state:'running', address:addresses.skills})
          if (url.pathname === '/api/skills/settings') return json({topics:[],sort:'stars'})
          if (url.pathname === '/api/skills/sync') return json({running:false,errors:[]})
          if (url.pathname === '/api/skills/library') return json({directory:'',items:[]})
          if (url.pathname === '/api/skills/catalog') return json({items:[],total:0,page:1,size:12})
        }
        if (url.pathname === '/api/orca/status') {
          const {canStop, ownedBySession, instanceId, ...summary} = orca
          return json(url.searchParams.get('manage') === '1' ? orca : summary)
        }
        if (url.pathname === '/api/read/providers') return json([
          {id: 'deepl', name: 'DeepL', kind: 'engine', configured: false, local: false, revision: 'v1', models: []},
        ])
        if (url.pathname === '/api/read/xiaoshi') return json({state: 'missing', hint: ''})
        if (url.pathname === '/api/read/items') return json([])
        if (url.pathname === '/api/read/auto-summary') return json({enabled: false, available: false, changed: false})
        if (url.pathname === '/api/note/agent') return json({messages: [], busy: false})
        if (url.pathname === '/api/note/agent/catalog') return json({state:'missing', models:[], agents:[]})
        if (url.pathname === '/api/write/projects') return json([project])
        if (url.pathname === '/api/write/compilers') return json({ engines: ['pdflatex'], synctex: false })
        if (url.pathname === '/api/write/projects/test/sync') {
          assert.equal(url.searchParams.get('revision'), project.revision)
          return json({ project, taskActive: false, taskUncertain: false, buildKey: '' })
        }
        if (url.pathname === '/api/write/projects/test/files') return json({
          project, files: [{path: project.main, kind: 'file', size: 10}],
        })
        if (url.pathname === '/api/write/projects/test/file') return route.fulfill({contentType: 'text/plain', body: 'Example text'})
        if (url.pathname === '/api/write/projects/test/build') return json({ok: false, hasPdf: false, issues: []})
        if (url.pathname === '/api/write/projects/test/conversations') {
          assert.equal(url.searchParams.get('botId'), 'writer')
          return json([{id: 'default', title: '新对话'}])
        }
        if (url.pathname === '/api/write/projects/test/assistant/previous') {
          assert.equal(url.searchParams.get('botId'), 'writer')
          assert.equal(url.searchParams.get('conversationId'), 'default')
          return json({available: false})
        }
        if (url.pathname === '/api/write/projects/test/messages') assert.equal(url.searchParams.get('conversationId'), 'default')
        if (url.pathname === '/api/write/projects/test/messages' || url.pathname === '/api/write/projects/test/citations') {
          return json([])
        }
        if (url.pathname === '/api/write/assistant') return json({
          bots: [{id: 'writer', name: '小编', agent: 'codex', model: 'demo'}],
          connected: states.write.live, hint: '', purpose: '论文助手',
        })
        const file = files.get(url.pathname === '/' ? '/index.html' : url.pathname)
        if (file) return route.fulfill({
          contentType: mime[file.fileName.split('.').at(-1)] || 'application/octet-stream',
          body: file.type === 'chunk' ? file.code : Buffer.from(file.source),
        })
      }
    }
    errors.push(req.method() + ' ' + url.pathname)
    return route.abort()
  })

  const manager = page.getByRole('dialog', { name: '插件管理' })
  const open = () => page.getByRole('button', { name: '插件管理', exact: true }).click()
  const close = () => manager.getByRole('button', { name: '关闭插件管理' }).click()
  const toggle = name => manager.getByRole('switch', { name, exact: true })
  const service = name => manager.getByRole('region', { name: name + ' 后台服务' })
  const status = (name, text) => service(name).getByText(text, { exact: true }).waitFor()
  const checkAddress = async (name, endpoint) => {
    const address = service(name).locator('code')
    assert.equal(await address.textContent(), endpoint ?? '—')
    assert.equal(await address.getAttribute('title') || '', endpoint ? 'http://' + endpoint : '')
  }
  const command = (name, action) => service(name).getByRole('button', { name: action, exact: true })
  const mode = name => page.getByRole('navigation').getByRole('button', { name, exact: true })
  const draft = page.frameLocator('.orca-frame').getByRole('textbox')
  const editor = page.frameLocator('[data-plugin="note"] iframe')
  const note = editor.getByRole('textbox', { name: 'NoteDiscovery' })
  const search = page.getByPlaceholder('搜索项目')
  const instruction = page.getByRole('textbox', {name: '输入写作要求'})
  await page.goto(origin)
  await page.getByRole('button', { name: '已有配对？', exact: true }).click()
  await page.getByRole('button', { name: '使用已有连接', exact: true }).click()
  await draft.fill('保留 Agent 会话')
  const railConnection = page.locator('.mode-rail').getByRole('button', { name: /本机连接|Orca 连接页/, includeHidden: true })
  assert.equal(await railConnection.count(), 0)
  await open()
  await status('Read', '运行中')
  await status('Write', '按需启动')
  await status('Note', '按需启动')
  await status('Skills', '按需启动')
  await manager.getByRole('button', { name: '独立打开 NoteDiscovery' }).waitFor()
  await status('Orca', '运行中')
  assert.deepEqual(calls, [])
  assert.equal(noteFrames, 0)
  assert.ok(await command('Read', '启动').isDisabled())
  assert.ok(await command('Write', '重启').isDisabled())
  await checkAddress('Read', addresses.read)
  await checkAddress('Write')
  await checkAddress('Note')
  await command('Write', '启动').click()
  await status('Write', '运行中')
  await checkAddress('Write', addresses.write)
  for (const name of ['Read', 'Write', 'Note', 'Skills']) {
    await command(name, '重启').scrollIntoViewIfNeeded()
    assert.ok(await service(name).evaluate(el => el.scrollWidth <= el.clientWidth))
    assert.ok(await manager.locator('.plugin-list').evaluate(el => el.scrollWidth <= el.clientWidth))
    for (const action of ['启动', '停止', '重启']) {
      const rect = await command(name, action).boundingBox()
      assert.ok(rect.x >= 0 && rect.x + rect.width <= 320 && rect.y >= 0 && rect.y + rect.height <= 600)
    }
  }
  if (process.env.YY_TEST_SHOTS) {
    await page.setViewportSize({width: 1280, height: 960})
    const list = manager.locator('.plugin-list')
    for (const colorScheme of ['dark', 'light']) {
      await page.emulateMedia({colorScheme})
      await list.evaluate(el => { el.scrollTop = 0 })
      await manager.screenshot({path: '.cache/services-' + colorScheme + '.png'})
      await list.evaluate(el => { el.scrollTop = el.scrollHeight })
      await manager.screenshot({path: '.cache/services-bottom-' + colorScheme + '.png'})
    }
  }
  await close()
  await page.setViewportSize({width: 1280, height: 800})
  await page.emulateMedia({colorScheme: 'light'})
  await mode('Write').click()
  assert.equal(await railConnection.count(), 0)
  await search.fill('论文')
  states.write.live = true
  await page.getByRole('button', {name: project.name, exact: true}).click()
  await page.getByRole('button', {name: '断开实时写作'}).waitFor()
  await page.locator('.cm-content').getByText('Example text').waitFor()
  await instruction.fill('保留小编未发送的修改要求')
  await open()
  await status('Write', '运行中')
  const bounds = await manager.boundingBox()
  assert.equal(bounds.height, 460)
  await command('Write', '重启').click()
  await command('Write', '确认重启').waitFor()
  assert.deepEqual(await manager.boundingBox(), bounds)
  await command('Write', '取消').click()
  assert.deepEqual(calls, [['write', { action: 'start' }]])
  await command('Write', '重启').click()
  await command('Write', '确认重启').click()
  await status('Write', '重启中')
  assert.ok(await command('Write', '停止').isDisabled())
  assert.ok(await command('Write', '重启').isDisabled())
  await status('Read', '运行中')
  assert.ok(await command('Read', '停止').isEnabled())
  await close()
  await open()
  await status('Write', '重启中')
  assert.ok(await toggle('Write').isDisabled())
  restart.resolve()
  await status('Write', '运行中')
  await checkAddress('Write', addresses.write)
  await status('Read', '运行中')
  await checkAddress('Read', addresses.read)
  await command('Write', '停止').click()
  await status('Write', '已停止')
  await checkAddress('Write')
  assert.equal(await toggle('Write').getAttribute('aria-checked'), 'true')
  await close()
  assert.ok(await mode('Write').isVisible())
  await page.getByRole('main').getByRole('button', {name: '启动 Write 后台'}).waitFor()
  states.read.busy = true
  await open()
  await status('Read', '运行中')
  assert.ok(await command('Read', '停止').isDisabled())
  assert.ok(await command('Read', '重启').isDisabled())
  await status('Write', '已停止')
  await checkAddress('Write')
  const portConflict = 'Write 后台端口 127.0.0.1:6771 已被占用，请释放端口后重试。'
  reject = portConflict
  await command('Write', '启动').click()
  await service('Write').getByText(portConflict).waitFor()
  await checkAddress('Write')
  await checkAddress('Read', addresses.read)
  assert.equal(await toggle('Write').getAttribute('aria-checked'), 'true')
  reject = ''
  await command('Write', '启动').click()
  await status('Write', '运行中')
  await checkAddress('Write', addresses.write)
  assert.equal(await service('Write').getByText(portConflict).count(), 0)
  await close()
  states.read.busy = false
  assert.equal(await search.inputValue(), '论文')
  assert.equal(await instruction.inputValue(), '保留小编未发送的修改要求')
  await page.getByRole('button', {name: '连接实时写作', exact: true}).waitFor()

  // Synchronising another tab's switch must neither erase our draft nor
  // repeat its backend command. Only the shell's storage listener runs here.
  const sibling = await context.newPage()
  await sibling.route('**/*', route => route.fulfill({contentType: 'text/html', body: '<body></body>'}))
  await sibling.goto(origin)
  const syncPreference = disabled => sibling.evaluate(ids => {
    localStorage.setItem('yy.plugins.disabled.v1', JSON.stringify(ids))
  }, disabled)
  await syncPreference(['write'])
  await mode('Write').waitFor({state: 'hidden'})
  // Note is next after Write. Start its own backend once on first access.
  await note.fill('保留 Note 草稿')
  assert.equal(await mode('Note').getAttribute('aria-current'), 'page')
  assert.equal(noteFrames, 1)
  await syncPreference([])
  await mode('Write').click()
  assert.equal(await instruction.inputValue(), '保留小编未发送的修改要求')
  await sibling.close()

  // An explicit disable unmounts the panel. Do not let it discard a draft.
  await open()
  await status('Write', '运行中')
  await status('Note', '运行中')
  await checkAddress('Note', addresses.note)
  await toggle('Write').click()
  await service('Write').getByText(/小编有未发送的内容/).waitFor()
  assert.equal(await toggle('Write').getAttribute('aria-checked'), 'true')
  await close()
  assert.equal(await instruction.inputValue(), '保留小编未发送的修改要求')
  await instruction.fill('')
  await open()
  await status('Write', '运行中')
  reject = '当前任务尚未完成，未停止服务。'
  await toggle('Write').click()
  await service('Write').getByText(reject).waitFor()
  assert.equal(await toggle('Write').getAttribute('aria-checked'), 'true')
  reject = ''
  await toggle('Write').click()
  await status('Write', '已停止')
  await close()
  await mode('Write').waitFor({state: 'hidden'})
  await search.waitFor({state: 'detached'})
  assert.equal(await note.inputValue(), '保留 Note 草稿')
  assert.equal(noteFrames, 1)
  states.read.live = true
  await open()
  await status('Write', '已停止')
  await checkAddress('Write')
  assert.equal(await toggle('Write').getAttribute('aria-checked'), 'false')
  await toggle('Write').click()
  await status('Write', '运行中')
  await checkAddress('Write', addresses.write)
  await toggle('Read').click()
  await command('Read', '确认停用').waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await toggle('Read').getAttribute('aria-checked'), 'true')
  await toggle('Read').click()
  await command('Read', '确认停用').click()
  await status('Read', '已停止')
  await checkAddress('Read')
  reject = '启动失败，请检查 Python。'
  await toggle('Read').click()
  await service('Read').getByText(reject).waitFor()
  assert.equal(await toggle('Read').getAttribute('aria-checked'), 'false')
  reject = ''
  await command('Read', '启动').click()
  await status('Read', '运行中')
  await checkAddress('Read', addresses.read)
  await command('Read', '重启').click()
  await status('Read', '运行中')
  await checkAddress('Read', addresses.read)
  await checkAddress('Write', addresses.write)
  await close()
  await mode('Read').waitFor()
  await mode('Write').waitFor()

  // The separate Note origin must acknowledge saved edits before YY can stop it.
  await open()
  await status('Note', '运行中')
  await toggle('Note').click()
  await service('Note').getByText(/Note 还有未保存的内容/).waitFor()
  assert.equal(await toggle('Note').getAttribute('aria-checked'), 'true')
  await close()
  await editor.getByRole('button', { name: 'Save' }).click()
  await open()
  await status('Note', '运行中')
  const restarted = page.waitForResponse(res => res.url() === origin + '/api/yy/services/note' &&
    res.request().method() === 'POST' && res.request().postDataJSON().action === 'restart')
  await command('Note', '重启').click()
  await restarted
  await status('Note', '运行中')
  await close()
  assert.equal(await note.inputValue(), '保留 Note 草稿')
  assert.equal(noteFrames, 1)
  await open()
  await status('Note', '运行中')
  await toggle('Note').click()
  await status('Note', '已停止')
  await checkAddress('Note')
  await close()
  await mode('Note').waitFor({state: 'hidden'})
  await page.locator('[data-plugin="note"] iframe').waitFor({state: 'detached'})
  // After Note the next enabled panel is now Skills. Verify the original
  // wrap-around to Agent once the last plugin is disabled as well.
  assert.equal(await mode('Skills').getAttribute('aria-current'), 'page')
  await page.locator('.sk-results .sk-empty').getByText('清空筛选').waitFor()
  await open()
  await status('Skills','运行中')
  await checkAddress('Skills',addresses.skills)
  await command('Skills','重启').click()
  await status('Skills','运行中')
  await toggle('Skills').click()
  await status('Skills','已停止')
  await close()
  await mode('Skills').waitFor({state:'hidden'})
  assert.equal(await mode('Agent').getAttribute('aria-current'), 'page')
  assert.equal(await railConnection.count(), 0)
  assert.equal(await draft.inputValue(), '保留 Agent 会话')
  assert.equal(frames, 1)
  assert.deepEqual(orcaCalls, [])

  // Only this YY session's own instance is eligible for the implicit stop
  // on disable. A previous workspace's instance may still allow manual stop.
  Object.assign(orca, {canStop: true, instanceId: 'shared', ownedBySession: false})
  await open()
  await status('Orca', '运行中')
  const agent = toggle('Agent')
  const enabled = checked => manager.getByRole('switch', {name: 'Agent', checked}).waitFor()
  await agent.click()
  await enabled(false)
  await agent.click()
  await enabled(true)
  await close()
  assert.deepEqual(orcaCalls, [])

  Object.assign(orca, {instanceId: 'current', ownedBySession: true})
  await open()
  await service('Orca').getByText(/关闭 YY 启动窗口会停止此后台/).waitFor()
  await agent.click()
  await command('Orca', '取消').click()
  await enabled(true)
  await agent.click()
  await command('Orca', '仅隐藏').click()
  await enabled(false)
  await agent.click()
  await enabled(true)
  assert.deepEqual(orcaCalls, [])
  await agent.click()
  await command('Orca', '停用并停止').click()
  await status('Orca', '已停止')
  await enabled(false)
  assert.deepEqual(orcaCalls, [['/api/orca/stop', 'current', '1']])
  await agent.click()
  await status('Orca', '运行中')
  await enabled(true)
  assert.deepEqual(orcaCalls, [['/api/orca/stop', 'current', '1'], ['/api/orca/start', undefined, '1']])
  await close()
  assert.deepEqual(calls, [
    ['write', { action: 'start' }], ['write', { action: 'restart', confirmLive: true }],
    ['write', { action: 'stop' }], ['write', { action: 'start' }], ['write', { action: 'start' }],
    ['note', { action: 'start' }],
    ['write', { action: 'stop' }], ['write', { action: 'stop' }], ['write', { action: 'start' }],
    ['read', { action: 'stop', confirmLive: true }], ['read', { action: 'start' }], ['read', { action: 'start' }],
    ['read', { action: 'restart' }],
    ['note', { action: 'restart' }], ['note', { action: 'stop' }],
    ['skills', { action: 'restart' }], ['skills', { action: 'stop' }],
  ])
  assert.deepEqual(errors, [])
})
