import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron } from 'playwright-core'
import { samplePDF } from '../fixtures/sample-pdf.mjs'

// Run separately after building dist or packaging the Windows desktop app.
const project = resolve(import.meta.dirname, '../..')
const packaged = process.env.YY_TEST_PACKAGED === '1' || process.argv.includes('--packaged')
const host = '127.0.0.1'
const health = { app: 'yy-research', version: 1 }
const args = packaged ? [] : ['desktop/main.cjs']
const cwd = packaged
  ? resolve(process.env.YY_PACKAGE_DIR || join(project, 'release'), 'YY-Research')
  : project

function executable() {
  if (packaged) return join(cwd, 'YY-Research.exe')
  // Requiring electron can trigger a download if its runtime is missing.
  for (const file of ['path.txt', 'dist/electron.exe']) {
    assert.ok(existsSync(join(project, 'node_modules/electron', file)), '请先安装 Electron 运行环境')
  }
  return createRequire(import.meta.url)('electron')
}

function environment(home, port, proxy) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|WINDIR|PATHEXT|COMSPEC|PROCESSOR_ARCHITECTURE|SYSTEMDRIVE)$/i.test(key)))
  const system = join(process.env.SystemRoot, 'System32')
  Object.assign(env, {
    PATH: [system, process.env.SystemRoot, join(system, 'WindowsPowerShell/v1.0')].join(';'),
    USERPROFILE: home, HOME: home, TEMP: home, TMP: home,
    LOCALAPPDATA: join(home, 'Local'), APPDATA: join(home, 'Roaming'),
    YY_PORT: String(port), YY_NO_OPEN: '1', YY_SKILLS_CATALOG_REPO: '',
    YY_SHARED_SKILLS_DATA: join(home, 'shared'),
    // Also contain any early Node fetch (e.g. an Orca probe) before CDP attaches.
    NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: host + ':' + port,
  })
  for (const name of ['READ', 'WRITE', 'NOTE', 'SKILLS']) {
    env['YY_' + name + '_DATA'] = join(home, name)
    env['YY_' + name + '_PORT'] = '0'
    env['YY_' + name + '_ORCA_DISABLED'] = '1'
  }
  if (!packaged) env.npm_node_execpath = process.execPath
  return env
}

async function listen(server, port = 0) {
  server.listen(port, host)
  await once(server, 'listening')
  return server.address().port
}

async function visible(window, expected) {
  for (let i = 0; i < 100; i++) {
    if (await window.evaluate(win => win.isVisible()) === expected) return
    await delay(50)
  }
  assert.fail(expected ? '主窗口未显示' : '关闭后主窗口未隐藏')
}

async function checkHealth(origin) {
  const response = await fetch(origin + '/api/yy/health', { redirect: 'error', signal: AbortSignal.timeout(3000) })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), health)
}

async function changeService(origin, name, action) {
  const response = await fetch(origin + '/api/yy/services/' + name, {
    method: 'POST', headers: { origin, 'x-yy-action': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ action }), signal: AbortSignal.timeout(20000),
  })
  assert.equal(response.status, 200, name + ' ' + action)
  return response.json()
}

async function isolate(desktop, origin) {
  await desktop.context().route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin || url.pathname.startsWith('/api/')) return route.abort()
    return route.continue()
  })
  await desktop.context().routeWebSocket('**/*', socket => socket.close())
}

async function waitForRead(origin, busy) {
  for (let i = 0; i < 100; i++) {
    const reply = await fetch(origin + '/api/yy/services/read', { signal: AbortSignal.timeout(5000) })
    const state = await reply.json()
    if (state.state === 'running' && state.busy === busy && !state.live) return state.address
    await delay(100)
  }
  assert.fail('Read 未进入预期状态 busy=' + busy)
}

const defaultMetrics = ['sciif', 'sci', 'sciUp', 'ccf']
const savedMetrics = [...defaultMetrics, 'zju', 'cpu']

async function checkRatingSettings(page, origin) {
  const form = page.getByRole('form', {name:'easyScholar 配置'})
  const checkbox = name => form.getByRole('checkbox', {name, exact:true})
  const button = name => page.getByRole('button', {name, exact:true})
  const initial = page.waitForResponse(origin + '/api/read/easyscholar/settings')
  await button('配置 easyScholar').click()
  const settings = await (await initial).json()
  assert.equal(settings.configured, false)
  assert.deepEqual(settings.selectedMetrics, defaultMetrics)
  const schools = new Map(settings.metricOptions.filter(item => item.category === 'school').map(item => [item.key, item.label]))
  assert.equal(schools.size, 19)
  assert.equal(settings.metricOptions.length, 45)
  assert.equal('marketSuggestions' in settings, false)
  assert.equal(schools.get('zju'), '浙江大学')
  assert.equal(schools.get('cpu'), '中国药科大学')
  await form.getByRole('tab', {name:'高校评级', selected:true}).waitFor()
  await form.getByRole('link', {name:'数据集市场'}).waitFor()
  await form.getByText(/更多高校和自定义数据集将在后续版本中陆续支持/).waitFor()
  assert.equal(await form.getByText(/市场检索词|南开大学/).count(), 0)
  for (const name of ['影响因子 IF', 'JCR 分区', '中科院分区', 'CCF']) {
    assert.equal(await checkbox(name).isChecked(), true, name)
  }
  assert.equal(await checkbox('自动查询期刊评级').isChecked(), false)
  assert.equal(await checkbox('对外经济贸易大学').isChecked(), false)
  const search = form.getByRole('searchbox', {name:'搜索指标、学校名称或缩写'})
  await search.fill('ZJU')
  await checkbox('对外经济贸易大学').waitFor({state:'hidden'})
  await checkbox('浙江大学').check()
  // Match a real alias that is neither the API key nor part of the full name.
  await search.fill('中国药大')
  await checkbox('浙江大学').waitFor({state:'hidden'})
  await checkbox('中国药科大学').check()
  // The fake key is only written to the disposable Read profile. The route
  // allowlist blocks connection tests, automatic lookups and manual queries.
  await form.getByLabel('API Key', {exact:true}).fill('desktop-fixture-only')
  const save = page.waitForResponse(origin + '/api/read/easyscholar/save')
  await form.getByRole('button', {name:'保存', exact:true}).click()
  const result = await save
  assert.equal(result.status(), 200)
  const data = await result.json()
  assert.equal(data.automatic, false)
  assert.deepEqual(data.selectedMetrics, savedMetrics)
  await form.getByText(/已保存/).waitFor()
  await button('关闭设置').click()
  await button('期刊评级设置').click()
  await checkbox('浙江大学').waitFor()
  await form.getByRole('button', {name:'同步指标'}).waitFor()
  assert.equal(await form.getByRole('tab').count(), 4)
  assert.equal(await checkbox('浙江大学').isChecked(), true)
  assert.equal(await checkbox('中国药科大学').isChecked(), true)
  await form.getByRole('button', {name:'恢复默认'}).click()
  assert.equal(await checkbox('浙江大学').isChecked(), false)
  assert.equal(await checkbox('中国药科大学').isChecked(), false)
  await button('关闭设置').click()
}

async function checkRead(page, origin) {
  // The first launch may have already recorded a welcome tour in this temporary profile.
  await page.evaluate(() => localStorage.setItem('yy.tours.v1', JSON.stringify({ '@auto': { state:'skipped' } })))
  // Permit only library operations and local settings on this test's workspace. The context
  // still blocks every external request, model, subscription submission and pairing.
  await page.route(origin + '/api/read/**', route => {
    const request = route.request()
    const { pathname } = new URL(request.url())
    if (request.method() === 'POST' && ['/api/read/files', '/api/read/easyscholar/save'].includes(pathname))
      return route.continue()
    if (request.method() === 'GET' && pathname === '/api/read/easyscholar/settings') return route.continue()
    if (request.method() === 'GET' &&
        /^\/api\/read\/(?:items|items\/[a-f0-9]{32}\/(?:pdf|metadata)|paper-subscription|auto-summary)$/.test(pathname))
      return route.continue()
    return route.abort()
  })
  const initialPreference = page.waitForResponse(origin + '/api/read/auto-summary', {timeout:25000})
  await page.goto(origin + '/index.html?plugin=read')
  await page.locator('[data-guide="read-upload"]:enabled').waitFor({timeout:20000})
  const preference = await initialPreference
  assert.equal(preference.status(), 200, await preference.text())
  assert.equal((await preference.json()).enabled, false)
  const auto = page.getByRole('switch', {name:'小记自动补全'})
  await page.locator('.rl-auto-summary:enabled').waitFor()
  assert.equal(await auto.getAttribute('aria-checked'), 'false')
  assert.equal(await auto.getAttribute('title'), '让小记为历史论文补全摘要和引用')

  const abstract = 'We study sparse attention models.'
  const pdf = samplePDF('Desktop paper')
  // Replace just page one's text stream, keeping byte offsets and /Length intact.
  const marker = pdf.indexOf('stream\n')
  assert.ok(marker >= 0)
  const start = marker + 'stream\n'.length
  const size = pdf.indexOf('\nendstream', start) - start
  const text = 'BT /F1 12 Tf 48 710 Td (Published as a conference paper at ICLR 2024) Tj ' +
    `0 -18 Td (Abstract) Tj 0 -18 Td (${abstract}) Tj 0 -18 Td (1 Introduction) Tj ET`
  assert.ok(text.length <= size)
  pdf.write(text.padEnd(size), start, size, 'ascii')
  const name = 'Desktop paper.pdf'
  await page.locator('.rl-library input[type=file]').setInputFiles({name, mimeType:'application/pdf', buffer:pdf})
  const row = page.getByRole('option', {name, exact:true})
  await row.getByText('ICLR · 2024', {exact:true}).waitFor()
  await row.click()
  const details = page.locator('.rl-details')
  if (!await details.isVisible()) await page.getByRole('button', {name:'显示详情'}).click()
  await details.getByText(abstract, {exact:true}).waitFor()
  await details.getByRole('button', {name:'补全论文信息'}).click()
  const dialog = page.getByRole('dialog', {name:'补全论文信息'})
  await dialog.getByText(/请启动 Note/).waitFor()
  const note = dialog.getByRole('checkbox', {name:'请小记整理论文'})
  assert.ok(await note.isDisabled())
  assert.equal(await note.isChecked(), false)
  await dialog.getByRole('button', {name:'取消'}).click()
  // Check the actual packaged batch dialog with an offline Bot. This probe
  // is local to the test and must neither start Note nor submit the paper.
  const probe = origin + '/api/note/agent/paper-status'
  await page.route(probe, route => route.fulfill({json:{bot:'unavailable',papers:true}}))
  await page.getByRole('button', {name:'批量补全'}).click()
  await dialog.getByText('已选 1 / 1 篇').waitFor()
  await dialog.getByRole('button', {name:'重新检测小记'}).waitFor()
  assert.ok(await note.isChecked())
  const confirm = dialog.getByRole('button', {name:'开始补全'})
  assert.ok(await confirm.isDisabled())
  await note.uncheck()
  assert.ok(await confirm.isEnabled())
  await dialog.getByRole('button', {name:'取消'}).click()
  await page.unroute(probe)
  assert.equal(await auto.getAttribute('aria-checked'), 'false')
  await checkRatingSettings(page, origin)
}

async function closeMenu(desktop, select) {
  return desktop.evaluate(({ Menu }, label) => {
    const items = Menu.getApplicationMenu().items[0].submenu.items
      .find(item => item.label === '关闭窗口时').submenu.items
    if (label) items.find(item => item.label === label).click()
    return items.find(item => item.checked)?.label
  }, select)
}

async function waitForPrompt(desktop, index) {
  for (let i = 0; i < 100; i++) {
    const prompt = await desktop.evaluate((_, i) => globalThis.prompts[i], index)
    if (prompt) return prompt
    await delay(50)
  }
  assert.fail('未显示关闭确认框')
}

for (const own of [true, false]) {
  const name = own ? '关窗选择、托盘恢复和退出释放端口' : '复用网页工作台，退出停止全部插件，关闭偏好跨启动保留'
  test((packaged ? '桌面包' : '桌面源码') + ' · ' + name, { timeout: 90000 }, async t => {
    const temp = realpathSync(tmpdir())
    const stage = mkdtempDisposableSync(join(temp, 'YY 桌面测试-'))
    assert.equal(dirname(realpathSync(stage.path)), temp)
    const proxy = createServer((_, res) => res.writeHead(403).end())
    proxy.on('connect', (_, socket) => socket.destroy())
    const reservation = createServer()
    let desktop, child, web, readAddress
    const workers = new Map()
    t.after(async () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        await Promise.all([
          desktop.waitForEvent('close', { timeout: 10000 }),
          desktop.evaluate(({ app }) => app.exit(1)).catch(() => {}),
        ])
      }
      // Failure cleanup only. A passing test must have stopped both processes itself.
      if (web?.pid && web.exitCode === null && web.signalCode === null) {
        for (const name of workers.keys()) await changeService(origin, name, 'stop').catch(() => {})
        if (web.kill()) await once(web, 'exit', { signal: AbortSignal.timeout(5000) })
      }
      for (const server of [reservation, proxy]) {
        if (!server.listening) continue
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
      }
      // Chromium helpers can briefly keep files open on Windows.
      for (let i = 0; ; i++) {
        try { stage.remove(); break } catch (error) {
          if (i === 24 || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) throw error
          await delay(200)
        }
      }
    })

    const proxyPort = await listen(proxy)
    const port = await listen(reservation)
    await new Promise(resolve => reservation.close(resolve))
    const origin = 'http://' + host + ':' + port
    const env = environment(stage.path, port, 'http://' + host + ':' + proxyPort)
    const executablePath = executable()
    if (!own) {
      // Start the independent Web launcher first, under the same isolated user
      // as Electron. It has no desktop parent or IPC channel.
      const root = packaged ? join(cwd, 'app') : project
      const node = packaged ? join(root, 'runtime/node.exe') : process.execPath
      web = spawn(node, ['scripts/launch-yy.mjs'], {
        cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
      })
      await once(web, 'spawn')
      const [line] = await once(web.stdout, 'data', { signal: AbortSignal.timeout(15000) })
      assert.ok(line.toString().includes(origin))
      await checkHealth(origin)
      for (const name of ['read', 'write', 'skills', 'note']) {
        const service = await changeService(origin, name, 'start')
        assert.equal(service.state, 'running', name + ' 应正常启动')
        assert.match(service.address, /^127\.0\.0\.1:\d+$/)
        workers.set(name, service.address)
      }
      readAddress = workers.get('read')
    }
    desktop = await _electron.launch({ executablePath, args, cwd, env, chromiumSandbox: true })
    // Playwright disposes the desktop handle when it emits 'close'.
    child = desktop.process()
    await isolate(desktop, origin)
    const page = await desktop.firstWindow()
    await page.waitForURL(origin + '/')
    await page.locator('nav[data-guide="shell-nav"]').waitFor()
    const window = await desktop.browserWindow(page)
    await visible(window, true)
    const profile = join(env.LOCALAPPDATA, 'YY-Research', 'Desktop')
    assert.deepEqual(await desktop.evaluate(({ app, BrowserWindow }) => {
      const [win] = BrowserWindow.getAllWindows()
      const pid = win.webContents.getOSProcessId()
      return [app.isPackaged, app.getPath('userData'), app.getPath('sessionData'),
        app.getAppMetrics().find(metric => metric.pid === pid)?.sandboxed]
    }), [packaged, profile, profile, true])
    assert.deepEqual(await page.evaluate(() => [typeof require, typeof process, typeof Buffer]),
      ['undefined', 'undefined', 'undefined'])

    // Exercise the actual close handler, replacing only the native dialog.
    await desktop.evaluate(({ dialog }) => {
      globalThis.prompts = []
      globalThis.answer = { response: 2, checkboxChecked: true }
      dialog.showMessageBox = async (_, options) => {
        globalThis.prompts.push(options)
        return globalThis.answer
      }
    })
    await window.evaluate(win => win.close())
    await visible(window, true)
    const prompt = await waitForPrompt(desktop, 0)
    assert.deepEqual(prompt.buttons, ['退出并停止后台', '收起到托盘', '取消'])
    assert.equal(prompt.checkboxLabel, '记住我的选择')
    assert.equal(prompt.defaultId, 1)
    assert.equal(prompt.cancelId, 2)
    assert.equal(await closeMenu(desktop), '每次询问', '取消时不保存勾选')
    await checkHealth(origin)

    if (own) {
      await checkRead(page, origin)
      t.diagnostic('桌面 Read 导入 PDF，识别 ICLR · 2024 和原摘要，小记不可用时禁止派单')
      if (packaged) {
        // Probe real bundled workers in temporary, isolated data directories.
        const get = async path => {
          const response = await fetch(origin + path, { signal: AbortSignal.timeout(20000) })
          assert.equal(response.status, 200, path)
          return response.json()
        }
        assert.deepEqual(await get('/api/read/orca/live'), { connected: false })
        assert.deepEqual(await get('/api/write/projects'), [])
        assert.ok((await get('/api/skills/catalog?grouped=true')).total > 0)
        const note = await changeService(origin, 'note', 'start')
        assert.equal(note.state, 'running')
        assert.match(note.address, /^127\.0\.0\.1:\d+$/)
        assert.equal((await fetch('http://' + note.address + '/health').then(r => r.json())).app, 'NoteDiscovery')
        t.diagnostic('独立目录内验证 Read、Write、Skills 离线索引和 Note 服务')
      }
    } else {
      assert.equal(web.exitCode, null)
      assert.equal(await waitForRead(origin, false), readAddress, '取消关闭应保留原 Read 服务')
      // A real click must open external links outside of the YY renderer.
      await desktop.evaluate(({ shell }) => {
        globalThis.openedLinks = []
        shell.openExternal = async url => { globalThis.openedLinks.push(url) }
      })
      await page.evaluate(() => localStorage.setItem('yy.tours.v1', JSON.stringify({ '@auto': { state: 'skipped' } })))
      await page.reload()
      await page.locator('nav[data-guide="shell-nav"]').waitFor()
      await page.evaluate(() => {
        const link = document.createElement('a')
        link.href = 'https://example.org/docs'
        link.innerText = '外部帮助'
        link.style.cssText = 'position:fixed;top:80px;left:80px;z-index:99999'
        document.body.append(link)
      })
      // The main process cancels this navigation. There is no load event for
      // Playwright to wait for, so wait for the browser handoff itself.
      await page.getByRole('link', { name: '外部帮助' }).click({ noWaitAfter: true })
      for (let i = 0; i < 60 && !await desktop.evaluate(() => globalThis.openedLinks.length); i++) {
        await delay(50)
      }
      assert.deepEqual(await desktop.evaluate(() => globalThis.openedLinks), ['https://example.org/docs'])
      assert.equal(page.url(), origin + '/')
      await page.evaluate(() => localStorage.setItem('yy-desktop-test', 'retained'))
    }
    await desktop.evaluate(() => { globalThis.answer = { response: 1, checkboxChecked: true } })
    await window.evaluate(win => win.close())
    await visible(window, false)
    assert.equal(await closeMenu(desktop), '收起到托盘')
    await checkHealth(origin)
    if (own) {
      const second = spawn(executablePath, args, { cwd, env, windowsHide: true, stdio: 'ignore', timeout: 15000 })
      assert.deepEqual(await once(second, 'exit'), [0, null])
      await visible(window, true)
      assert.equal(desktop.windows().length, 1)
      assert.equal(desktop.windows()[0], page)
      await window.evaluate(win => win.close())
      await visible(window, false)
      assert.equal(await desktop.evaluate(() => globalThis.prompts.length), 2)
    } else {
      assert.equal(await waitForRead(origin, false), readAddress, '收起到托盘应保留原 Read 服务')
    }
    // The explicit Ctrl+Q action must still ask, even with a saved tray choice.
    await desktop.evaluate(({ Menu }) => {
      globalThis.answer = { response: 2 }
      const quit = Menu.getApplicationMenu().items[0].submenu.items.find(item => item.accelerator === 'Ctrl+Q')
      if (!quit) throw Error('退出快捷键未注册')
      quit.click()
    })
    await visible(window, true)
    const explicit = await waitForPrompt(desktop, 2)
    assert.deepEqual(explicit.buttons, prompt.buttons)
    assert.equal(explicit.checkboxLabel, undefined)
    assert.equal(await closeMenu(desktop), '收起到托盘')
    await checkHealth(origin)
    if (own) {
      await closeMenu(desktop, '每次询问')
      assert.equal(await closeMenu(desktop), '每次询问')
      // Remember Exit. A fresh application must do an idle
      // check on its private channel and release the port without a dialog.
      await desktop.evaluate(({ dialog }) => {
        dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: true })
      })
      await Promise.all([desktop.waitForEvent('close', { timeout: 20000 }), window.evaluate(win => win.close())])
      assert.equal(child.exitCode, 0)
      await listen(reservation, port)
      await new Promise(resolve => reservation.close(resolve))
      desktop = await _electron.launch({ executablePath, args, cwd, env, chromiumSandbox: true })
      child = desktop.process()
      await isolate(desktop, origin)
      const reopened = await desktop.firstWindow()
      await reopened.waitForURL(origin + '/')
      await reopened.locator('nav[data-guide="shell-nav"]').waitFor()
      assert.equal(await closeMenu(desktop), '退出并停止后台')
      await desktop.evaluate(({ dialog }) => {
        globalThis.warnings = []
        dialog.showMessageBox = async (_, options) => {
          globalThis.warnings.push(options.detail)
          return { response: 2 }
        }
      })
      const next = await desktop.browserWindow(reopened)
      // A fresh Read process must retain only the explicitly saved selection.
      const metrics = await fetch(origin + '/api/read/easyscholar/settings', {signal:AbortSignal.timeout(20000)})
      assert.equal(metrics.status, 200)
      assert.deepEqual((await metrics.json()).selectedMetrics, savedMetrics)
      t.diagnostic('桌面 Read 验证默认评级、学校搜索、多选保存及跨启动保留')
      // Keep an incomplete request open in the disposable profile. The
      // remembered exit must ask again, without consuming or saving a PDF.
      const upload = request(origin + '/api/read/files', { method: 'POST',
        headers: { origin, 'x-yy-action': '1', 'content-length': '1024',
          'content-type': 'multipart/form-data; boundary=yyclose' } })
      upload.on('error', () => {})
      upload.write('--yyclose\r\nContent-Disposition: form-data; name="file"; filename="incomplete.pdf"\r\n' +
        'Content-Type: application/pdf\r\n\r\n%PDF-')
      try {
        await waitForRead(origin, true)
        await next.evaluate(win => win.close())
        for (let i = 0; i < 80 && !await desktop.evaluate(() => globalThis.warnings.length); i++) await delay(50)
        assert.match(await desktop.evaluate(() => globalThis.warnings[0]), /任务正在运行/)
        await visible(next, true)
        await checkHealth(origin)
      } finally { upload.destroy() }
      await waitForRead(origin, false)
      await Promise.all([desktop.waitForEvent('close', { timeout: 20000 }), next.evaluate(win => win.close())])
    } else {
      assert.equal(await waitForRead(origin, false), readAddress, '取消退出应保留原 Read 服务')
      // Playwright calls app.quit(). The independent Web process must exit
      // cleanly without a test signal, taking its workers with it.
      await desktop.evaluate(() => { globalThis.answer = { response: 0 } })
      await Promise.all([desktop.waitForEvent('close', { timeout: 20000 }), desktop.close()])
      assert.equal(child.exitCode, 0)
      if (web.exitCode === null && web.signalCode === null) {
        await once(web, 'exit', { signal: AbortSignal.timeout(10000) })
      }
      assert.equal(web.exitCode, 0)
      const workerPorts = [...workers.values()].map(address => Number(new URL('http://' + address).port))
      assert.equal(new Set(workerPorts).size, 4)
      for (const released of [port, ...workerPorts]) {
        await listen(reservation, released)
        await new Promise(resolve => reservation.close(resolve))
      }
      t.diagnostic('退出复用的网页工作台后，YY、Read、Write、Skills 和 Note 均已释放端口')
      // This launch owns a fresh workspace, but must retain the same profile
      // and tray preference as the previous launch that reused Web.
      desktop = await _electron.launch({ executablePath, args, cwd, env, chromiumSandbox: true })
      child = desktop.process()
      await isolate(desktop, origin)
      const reopened = await desktop.firstWindow()
      await reopened.waitForURL(origin + '/')
      await reopened.locator('nav[data-guide="shell-nav"]').waitFor()
      assert.equal(await reopened.evaluate(() => localStorage.getItem('yy-desktop-test')), 'retained')
      assert.equal(await closeMenu(desktop), '收起到托盘')
      await (await desktop.browserWindow(reopened)).evaluate(win => win.close())
      await visible(await desktop.browserWindow(reopened), false)
      await checkHealth(origin)
      await desktop.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }) })
      await Promise.all([desktop.waitForEvent('close', { timeout: 20000 }), desktop.close()])
    }
    assert.equal(child.exitCode, 0)
    await listen(reservation, port)
  })
}
