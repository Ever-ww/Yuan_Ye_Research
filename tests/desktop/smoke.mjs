import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron } from 'playwright-core'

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

for (const own of [true, false]) {
  const name = own ? '关闭隐藏，重复启动恢复原窗口，确认退出后释放端口' : '复用已有 YY，退出后原服务仍可访问'
  test((packaged ? '桌面包' : '桌面源码') + ' · ' + name, { timeout: 90000 }, async t => {
    const temp = realpathSync(tmpdir())
    const stage = mkdtempDisposableSync(join(temp, 'YY 桌面测试-'))
    assert.equal(dirname(realpathSync(stage.path)), temp)
    let probes = 0
    // This server never forwards requests. Only the reuse case loads its page.
    const existing = createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/yy/health') {
        probes++
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(health))
      } else if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Existing YY</h1>')
      } else res.writeHead(403).end()
    })
    existing.on('connect', (_, socket) => socket.destroy())
    const reservation = createServer()
    let desktop, child
    t.after(async () => {
      for (const server of [reservation, existing]) {
        if (!server.listening) continue
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
      }
      if (child && child.exitCode === null && child.signalCode === null) {
        await Promise.all([
          desktop.waitForEvent('close', { timeout: 10000 }),
          desktop.evaluate(({ app }) => app.exit(1)).catch(() => {}),
        ])
      }
      // Chromium helpers can briefly keep files open on Windows.
      for (let i = 0; ; i++) {
        try { stage.remove(); break } catch (error) {
          if (i === 24 || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) throw error
          await delay(200)
        }
      }
    })

    const mockPort = await listen(existing)
    const port = own ? await listen(reservation) : mockPort
    if (own) await new Promise(resolve => reservation.close(resolve))
    const origin = 'http://' + host + ':' + port
    const env = environment(stage.path, port, 'http://' + host + ':' + mockPort)
    const executablePath = executable()
    desktop = await _electron.launch({ executablePath, args, cwd, env, chromiumSandbox: true })
    // Playwright disposes the desktop handle when it emits 'close'.
    child = desktop.process()
    await desktop.context().route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.origin !== origin || url.pathname.startsWith('/api/')) return route.abort()
      return route.continue()
    })
    await desktop.context().routeWebSocket('**/*', socket => socket.close())
    const page = await desktop.firstWindow()
    await page.waitForURL(origin + '/')
    if (own) await page.locator('nav[data-guide="shell-nav"]').waitFor()
    else {
      await page.getByRole('heading', { name: 'Existing YY' }).waitFor()
      assert.ok(probes > 0, '复用前应验证 YY 健康接口')
    }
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

    if (own) {
      if (packaged) {
        // Probe real bundled workers with temporary, empty data directories.
        // Renderer API requests are blocked separately so no pairing can occur.
        const get = async path => {
          const response = await fetch(origin + path, { signal: AbortSignal.timeout(20000) })
          assert.equal(response.status, 200, path)
          return response.json()
        }
        assert.deepEqual(await get('/api/read/orca/live'), { connected: false })
        assert.deepEqual(await get('/api/write/projects'), [])
        assert.ok((await get('/api/skills/catalog?grouped=true')).total > 0)
        const note = await fetch(origin + '/api/yy/services/note', {
          method: 'POST', headers: { origin, 'x-yy-action': '1', 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'start' }), signal: AbortSignal.timeout(20000),
        }).then(response => response.json())
        assert.equal(note.state, 'running')
        assert.match(note.address, /^127\.0\.0\.1:\d+$/)
        assert.equal((await fetch('http://' + note.address + '/health').then(r => r.json())).app, 'NoteDiscovery')
        t.diagnostic('独立目录内验证 Read、Write、Skills 离线索引和 Note 服务')
      }
      await window.evaluate(win => win.close())
      await visible(window, false)
      await checkHealth(origin)
      const second = spawn(executablePath, args, { cwd, env, windowsHide: true, stdio: 'ignore', timeout: 15000 })
      assert.deepEqual(await once(second, 'exit'), [0, null])
      await visible(window, true)
      assert.equal(desktop.windows().length, 1)
      assert.equal(desktop.windows()[0], page)
      const prompted = await desktop.evaluate(({ app, dialog }) => {
        let asked = false
        dialog.showMessageBox = async (_, options) => {
          asked = true
          return { response: options.cancelId }
        }
        app.quit()
        return asked
      })
      assert.ok(prompted, '停止本次启动的后台前应先确认')
      await visible(window, true)
      await checkHealth(origin)
    } else {
      // A real click must open external links outside of the YY renderer.
      await desktop.evaluate(({ shell }) => {
        globalThis.openedLinks = []
        shell.openExternal = async url => { globalThis.openedLinks.push(url) }
      })
      await page.evaluate(() => {
        const link = document.createElement('a')
        link.href = 'https://example.org/docs'
        link.innerText = '外部帮助'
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
    await desktop.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }) })
    // Playwright calls app.quit() and detaches the Node inspector.
    await Promise.all([desktop.waitForEvent('close', { timeout: 20000 }), desktop.close()])
    assert.equal(child.exitCode, 0)
    if (own) await listen(reservation, port)
    else {
      await checkHealth(origin)
      // The fixture holds no credentials. Check that the same desktop storage
      // survives a complete exit without reading any real browser profile.
      desktop = await _electron.launch({ executablePath, args, cwd, env, chromiumSandbox: true })
      child = desktop.process()
      const reopened = await desktop.firstWindow()
      await reopened.waitForURL(origin + '/')
      assert.equal(await reopened.evaluate(() => localStorage.getItem('yy-desktop-test')), 'retained')
      await Promise.all([desktop.waitForEvent('close', { timeout: 20000 }), desktop.close()])
      assert.equal(child.exitCode, 0)
      await checkHealth(origin)
    }
  })
}
