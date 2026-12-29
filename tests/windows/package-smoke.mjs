import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempDisposableSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { samplePDF } from '../fixtures/sample-pdf.mjs'
import { catalog } from '../../backend/src/orca/agent-registry.mjs'
import { verifyPackageLicenses } from '../../scripts/license-audit.mjs'
import { verifyPackageFonts } from '../../scripts/font-audit.mjs'

// Run separately after packaging, against the archive a user would unpack.
test('Windows 包可独立运行，重复启动复用同一工作台', { timeout: 200000 }, async t => {
  const temp = realpathSync(tmpdir())
  const stage = mkdtempDisposableSync(join(temp, 'YY 科研工作台-'))
  assert.equal(dirname(realpathSync(stage.path)), temp)
  let server
  t.after(async () => {
    // Windows locks the extracted runtime until the child process has exited.
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const closed = once(server, 'close')
      server.kill()
      await closed
    }
    // The frozen Read process exits on EOF a moment after a forced parent exit.
    for (let i = 0; ; i++) {
      try { stage.remove(); break } catch (error) {
        if (i === 24 || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) throw error
        await delay(200)
      }
    }
  })
  const zip = resolve(process.env.YY_PACKAGE_DIR || resolve(import.meta.dirname, '../../release'),
    'YY-Research-Windows-' + process.arch + '.zip')
  execFileSync(join(process.env.SystemRoot, 'System32/tar.exe'), ['-xf', zip, '-C', stage.path])
  const root = join(stage.path, 'YY-Research')
  const app = join(root, 'app')
  verifyPackageFonts(root)
  assert.ok(existsSync(join(root,'Uninstall.exe')))
  for (const file of ['uninstall.ps1','uninstall-cron.mjs','uninstall-catalog.mjs','uninstall-third-party.ps1']) {
    assert.deepEqual(readFileSync(join(app,'scripts',file)), readFileSync(resolve(import.meta.dirname,'../../scripts',file)))
  }
  verifyPackageLicenses(root)
  for (const file of ['download-orca.cmd','backend/src/orca/download.ps1','backend/src/orca/windows.mjs','backend/src/orca/service.mjs']) {
    assert.deepEqual(readFileSync(join(app,file)), readFileSync(resolve(import.meta.dirname,'../..',file)),file)
  }
  assert.match(readFileSync(join(root, '使用说明.txt'), 'utf8'), /fonts\\NOTICE\.md/)
  const helper = join('extensions', 'xiaoshi-form')
  assert.ok(readFileSync(join(root, '使用说明.txt'), 'utf8').includes(helper))
  for (const file of ['manifest.json', 'content.js', 'README.md']) {
    assert.deepEqual(readFileSync(join(root, helper, file)),
      readFileSync(resolve(import.meta.dirname, '../..', helper, file)), file)
  }
  for (const item of ['download-orca.cmd', 'backend/src/orca/windows.ps1', 'backend/src/orca/agent-diagnostics.mjs',
    'backend/src/orca/agent-cache.mjs', 'backend/src/orca/agent-launch.mjs',
    'backend/src/orca/agent-probe.mjs', 'backend/src/orca/agent-registry.mjs',
    'runtime/LICENSE', 'dist/index.html', 'runtime/yy-read/yy-read.exe', 'backend/src/read/orca-bot.cjs',
    'runtime/yy-read/_internal/tzdata/zoneinfo/Asia/Shanghai',
    'backend/src/write/orca-writer.cjs', 'backend/src/write/orca-recovery.cjs', 'backend/src/write/orca-tools.cjs',
    'backend/src/orca/orca-workspace.cjs', 'backend/src/orca/orca-journal.cjs', 'backend/src/orca/orca-prompts.cjs',
    'backend/src/orca/orca-steer.cjs', 'backend/src/orca/orca-switch.cjs', 'backend/src/shared-skills.mjs',
    'backend/src/write-proxy.mjs', 'dist/codemirror-LICENSES.txt',
    'backend/src/skills-proxy.mjs', 'backend/src/orca/skills-agent.mjs',
    'backend/src/yy/skills/yy-note-read/SKILL.md', 'backend/src/yy/diagnostics.mjs',
    'runtime/yy-note/yy-note.exe', 'backend/src/note/service.mjs',
    'backend/src/note/agent.mjs', 'backend/src/note/automations.mjs',
    'backend/src/note/paper-subscription.mjs', 'backend/src/note/paper-evidence.mjs',
    'backend/src/note/skills/notediscovery-markdown/SKILL.md',
    'backend/src/note/skills/yy-agent-diary/SKILL.md',
    'backend/src/orca/bot.cjs', 'backend/src/orca/orca-live.cjs', 'backend/src/orca/orca-live-text.cjs',
    'backend/src/orca/orca-bot-options.cjs',
    'dist/pdfjs/wasm/openjpeg.wasm', 'dist/pdfjs/LICENSE', 'dist/lucide-LICENSE.txt',
    'dist/marked-LICENSE.txt', 'dist/dompurify-LICENSE.txt', 'dist/dompurify-LICENSE-MPL.txt', 'dist/katex-LICENSE.txt']) {
    assert.ok(existsSync(join(app, item)), item)
  }
  for (const item of ['dist/agent-web', 'backend/src/orca/web-client.mjs', 'docs', 'backend/src/read/__pycache__']) {
    assert.equal(existsSync(join(app, item)), false, item)
  }

  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = listener.address().port
  listener.close()
  await once(listener, 'close')
  const origin = 'http://127.0.0.1:' + port
  // Only OS programs are available. No development Node, Python, TeX, uv or Git on PATH.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|WINDIR|PATHEXT|TEMP|TMP|COMSPEC|PROGRAMFILES|PROGRAMFILES\(X86\)|PROCESSOR_ARCHITECTURE|SYSTEMDRIVE)$/i.test(key)))
  const system = join(process.env.SystemRoot, 'System32')
  Object.assign(env, {
    PATH: [system, process.env.SystemRoot, join(system, 'WindowsPowerShell/v1.0')].join(';'),
    YY_PORT: String(port), YY_NO_OPEN: '1', USERPROFILE: stage.path, HOME: stage.path,
    APPDATA: join(stage.path, 'Roaming'), LOCALAPPDATA: join(stage.path, 'Local'),
    YY_NOTE_DATA: join(stage.path, '测试笔记'), YY_NOTE_PORT: '0', YY_NOTE_ORCA_DISABLED: '1',
    YY_SKILLS_DATA: join(stage.path, '测试技能'), YY_SKILLS_PORT: '0', YY_SKILLS_CATALOG_REPO: '',
    YY_SHARED_SKILLS_DATA: join(stage.path, '共享技能'),
  })
  env.YY_WRITE_DATA = join(stage.path, '测试论文')
  env.YY_WRITE_PORT = '0'
  env.YY_WRITE_ORCA_DISABLED = '1'
  env.YY_READ_DATA = join(stage.path, '测试文献')
  env.YY_READ_PORT = '0'
  env.YY_READ_ORCA_DISABLED = '1'
  // Keep the child handle for cleanup. The second launch goes through the compiled entry point.
  server = spawn(join(app, 'runtime/node.exe'), ['scripts/launch-yy.mjs'], {
    cwd: app, env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
  })
  const [line] = await once(server.stdout, 'data', { signal: AbortSignal.timeout(10000) })
  assert.ok(line.toString().includes(origin))
  const launch = execFileSync(join(root, process.arch === 'x64' ? 'YY-Research-Web.exe' : 'YY-Research.exe'), [], {
    env, windowsHide: true, timeout: 10000, encoding: 'utf8',
  })
  assert.ok(launch.includes(origin))
  assert.equal((await fetch(origin + '/api/yy/health').then(r => r.json())).app, 'yy-research')
  assert.deepEqual(await fetch(origin + '/api/read/orca/live').then(r => r.json()), { connected: false })
  const projectResponse = await fetch(origin + '/api/write/projects')
  const trace = projectResponse.headers.get('x-yy-request-id')
  assert.match(trace, /^[a-f0-9]{32}$/)
  assert.deepEqual(await projectResponse.json(), [])
  const sample = await fetch(origin + '/api/write/sample').then(r => r.json())
  assert.equal(sample.main, 'main.tex')
  assert.ok(sample.files['sections/analysis.tex'])
  const directory = await fetch(origin + '/api/skills/catalog?grouped=true').then(r=>r.json())
  assert.ok(directory.total > 0 && directory.items.length, 'The bundled catalog should work offline')
  const source = 'Imbad0202/academic-research-skills'
  const {items} = await fetch(origin + '/api/skills/catalog?grouped=true&repo=' + encodeURIComponent(source)).then(r=>r.json())
  assert.equal(items[0]?.repo, source)
  assert.equal(items[0].license, 'CC-BY-NC-4.0')
  assert.equal(items[0].licensePath, 'LICENSE')
  assert.equal(items[0].licenseStatus, 'identified')
  const note = await fetch(origin + '/api/yy/services/note', {
    method:'POST', headers:{origin,'x-yy-action':'1','content-type':'application/json'},
    body:JSON.stringify({action:'start'}),
  }).then(r=>r.json())
  assert.equal(note.state, 'running', note.detail)
  assert.match(note.address, /^127\.0\.0\.1:\d+$/)
  const notebook = 'http://' + note.address
  assert.equal((await fetch(notebook + '/health').then(r=>r.json())).app,'NoteDiscovery')
  const guide = await fetch(notebook + '/api/notes/AGENTS.md').then(r=>r.json())
  assert.equal(guide.frontmatter.type,'指南')
  assert.match(guide.content,/Read个人笔记/)
  assert.equal((await fetch(notebook + '/')).status,200)
  const readNotes = await fetch(origin + '/api/note/read-notes/'+'a'.repeat(32)).then(r=>r.json())
  assert.deepEqual(readNotes.items,[])
  const input = [
    {id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'YY Release Test',version:'1'}}},
    {method:'notifications/initialized'}, {id:2,method:'tools/list'},
    {id:3,method:'tools/call',params:{name:'health_check',arguments:{}}},
  ].map(v=>JSON.stringify({jsonrpc:'2.0',...v})).join('\n')+'\n'
  const output = execFileSync(join(app,'runtime/yy-note/yy-note.exe'),['--mcp',new URL(notebook).port],{
    input,env,windowsHide:true,encoding:'utf8',timeout:15000,
  })
  const [init,tools,check] = output.trim().split(/\r?\n/).map(line=>JSON.parse(line).result)
  assert.equal(init.serverInfo.name,'notediscovery-mcp')
  assert.ok(tools.tools.some(tool=>tool.name==='search_notes'))
  assert.ok(!tools.tools.some(tool=>tool.name==='create_note'))
  assert.equal(check.content[0].text,'NoteDiscovery OK')
  t.diagnostic('Offline Skills, Write sample, Note vault, Read notes and read-only Note MCP passed')
  const compilers = await fetch(origin + '/api/write/compilers').then(r => r.json())
  assert.ok(Array.isArray(compilers.engines))
  assert.equal(compilers.tinytex.supported, true)
  assert.equal(compilers.tinytex.state, 'idle')
  assert.equal(compilers.tinytex.downloaded, 0)
  const xiaoshi = await fetch(origin + '/api/read/xiaoshi').then(r => r.json())
  assert.equal(xiaoshi.state, 'unavailable')
  assert.equal(xiaoshi.paperContext, true)
  assert.ok(xiaoshi.hint)
  assert.deepEqual(await fetch(origin + '/api/read/xiaoshi/live').then(r => r.json()), { connected: false })
  const state = await fetch(origin + '/api/orca/status').then(r => r.json())
  assert.equal(typeof state.available, 'boolean')
  const pairRoutes = ['/api/orca/pair', '/api/orca/switch-and-pair'].map(path => origin + path)
  for (const url of pairRoutes) {
    const response = await fetch(url)
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), 'POST')
  }
  assert.equal('webClientReady' in state, false)
  assert.equal((await fetch(origin + '/agent-web/web-index.html')).status, 404)
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  try {
    const page = await browser.newPage()
    await returningUser(page)
    let settingsRequests = 0
    let settingsSnapshots = 0
    let pairRequests = 0
    await page.route(url => pairRoutes.includes(url.origin + url.pathname), route => {
      pairRequests++
      return route.abort()
    })
    page.on('request', request => {
      if (request.url() === origin + '/api/read/settings') settingsRequests++
      if (request.url() === origin + '/api/read/settings?cached=true') settingsSnapshots++
    })
    await page.goto(origin)
    if (state.available) {
      const connect = page.getByRole('button', { name: '连接本机 Orca', exact: true })
      await connect.waitFor()
      await page.getByRole('button', { name: '手动配对', exact: true }).click()
      const back = page.getByRole('button', { name: '返回本机连接', exact: true })
      await back.waitFor()
      await page.getByRole('heading', { name: 'Connect to Orca', exact: true }).waitFor()
      await page.getByLabel('Pairing URL or code', { exact: true }).waitFor()
      assert.ok(await connect.isHidden())
      assert.ok(await page.locator('.orca-frame').isHidden())
      await back.click()
      await connect.waitFor()
      await page.getByRole('button', { name: '已有配对？', exact: true }).click()
      await page.getByRole('button', { name: '使用已有连接', exact: true }).click()
      const frame = page.frameLocator('.orca-frame')
      await frame.locator('#web-runtime-pairing-code').waitFor({ timeout: 30000 })
      assert.ok(await connect.isHidden() && await back.isHidden())
      assert.equal(pairRequests, 0)
      assert.equal(await page.locator('.orca-frame').getAttribute('src'), 'http://127.0.0.1:6768/web-index.html')
      assert.equal(await frame.locator('title').textContent(), 'Orca Web')
      await page.locator('nav [data-plugin="agent"]').click()
      await connect.waitFor()
      await page.getByRole('button', { name: '手动配对', exact: true }).click()
      await back.waitFor()
      assert.ok(await page.locator('.orca-frame').isHidden())
      await back.click()
      assert.equal(pairRequests, 0)
    } else {
      await page.locator('.orca-actions:visible').waitFor()
    }
    const diagnostics = page.waitForResponse(origin + '/api/orca/diagnostics')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const response = await diagnostics
    assert.equal(response.status(), 200)
    const report = await response.json()
    assert.equal(report.agents.length, 47)
    assert.deepEqual(report.agents.map(a => a.id), catalog.map(a => a.id))
    const dialog = page.getByRole('dialog', { name: 'YY 设置 Agent' })
    await dialog.getByRole('button', { name: '重新检测' }).waitFor()
    const expand = dialog.getByRole('button', { name: '查看全部 47 项' })
    await expand.waitFor()
    assert.equal(await dialog.getByRole('listitem').count(), 3)
    await expand.click()
    await dialog.getByText('Codex', { exact: true }).waitFor()
    assert.equal(await dialog.getByRole('listitem').count(), 47)
    if (report.desktop.version) await dialog.getByText('v' + report.desktop.version, { exact: true }).waitFor()
    t.diagnostic('Desktop version=' + report.desktop.version + ', profile=' + report.profile)
    t.diagnostic('Orca Web available=' + state.available)
    // Once the workbench is open, an update may remove the old UI chunks.
    assert.equal(settingsRequests, 0)
    assert.equal(settingsSnapshots, 0)
    const snapshot = page.waitForResponse(origin + '/api/read/settings?cached=true')
    const oldAssets = /\/assets\/(settings|provider-guides)-[^/]+\.(js|css)$/
    await page.route(oldAssets, route => route.fulfill({ status: 404 }))
    await dialog.getByLabel('选择设置页面').selectOption({ label: 'Read' })
    const readSettings = page.getByRole('dialog', { name: 'YY 设置 Read' })
    await readSettings.locator('details[data-provider="orca"] form').waitFor({state:'attached'})
    await page.unroute(oldAssets)
    const local = await (await snapshot).json()
    assert.equal(settingsSnapshots, 1)
    assert.equal(settingsRequests, local.some(item => item.needsProbe) ? 1 : 0)
    assert.equal(await readSettings.locator('details[data-provider]:not([data-provider=xiaoshi])').count(), 12)
    assert.equal(await readSettings.locator('details[data-provider=xiaoshi]').count(), 1)
    assert.equal(await readSettings.locator('details[data-provider="orca"] :is(input, select)').count(), 0)
    assert.equal(await readSettings.locator('details[data-provider="baidu"] select[name="proxyMode"]').inputValue(), 'direct')
    assert.equal(await readSettings.locator('details[data-provider="google"] select[name="proxyMode"]').inputValue(), 'system')
    // Exercise the packaged Python service and DPAPI in the disposable profile.
    // Keep automatic lookup off and never send the fixture to easyScholar.
    const scholar = readSettings.locator('[data-guide="read.easyscholar"]')
    await scholar.locator('summary').click()
    await scholar.getByText('未配置', { exact: true }).waitFor()
    assert.equal(await scholar.getByRole('link', { name: '申请 API Key' }).getAttribute('href'),
      'https://www.easyscholar.cc/console/user/open')
    const fixture = 'yy-packaged-offline-test'
    await scholar.locator('input[name="key"]').fill(fixture)
    await scholar.getByRole('button', { name: '保存', exact: true }).click()
    await scholar.getByText('已配置', { exact: true }).waitFor()
    const ratingSettings = await fetch(origin + '/api/read/easyscholar/settings').then(r => r.json())
    assert.equal(ratingSettings.configured, true)
    assert.equal(ratingSettings.automatic, false)
    assert.deepEqual(ratingSettings.selectedMetrics, ['sciif', 'sci', 'sciUp', 'ccf'])
    const metrics = new Map(ratingSettings.metricOptions.map(item => [item.key, item]))
    assert.ok([...metrics.values()].filter(item => item.category === 'school').length >= 19)
    assert.equal(metrics.get('uibe').category, 'school')
    assert.equal(metrics.get('cpu').category, 'school')
    assert.equal(metrics.get('cpu').label, '中国药科大学')
    assert.ok(metrics.get('cpu').aliases.includes('中国药大'))
    for (const [key, label] of [['sciUpSmall', '中科院小类'], ['xrTop', '新锐 TOP']]) {
      assert.equal(metrics.get(key).category, 'publication', key)
      assert.equal(metrics.get(key).label, label)
    }
    assert.equal(JSON.stringify(ratingSettings).includes(fixture), false)
    const credentials = join(env.YY_READ_DATA, 'easyscholar.dat')
    assert.equal(readFileSync(credentials).includes(Buffer.from(fixture)), false)
    await scholar.getByRole('button', { name: '管理密钥' }).click()
    await scholar.getByRole('button', { name: '清除配置' }).click()
    await scholar.getByRole('button', { name: '确认清除' }).click()
    await scholar.getByText('未配置', { exact: true }).waitFor()
    assert.equal(existsSync(credentials), false)
    t.diagnostic('Read easyScholar settings saved and cleared offline')
    await readSettings.getByRole('button', { name: '关闭设置' }).click()
    const read = page.getByRole('button', { name: 'Read', exact: true })
    await read.click()
    await page.getByText('还没有文献', { exact: true }).waitFor()
    await page.locator('.rl-library input[type=file]').setInputFiles({
      name: '便携阅读.pdf', mimeType: 'application/pdf', buffer: samplePDF('Package smoke'),
    })
    const paper = page.getByRole('option', { name: '便携阅读.pdf' })
    await paper.dblclick()
    const text = page.locator('[data-page-number="1"] .textLayer').getByText('Research on sparse')
    await text.waitFor()
    await text.dblclick()
    await page.locator('.rt-message').getByText(/当前服务未配置/).waitFor()
    const selected = await page.locator('.rt-input').textContent()
    assert.ok(selected.length > 0)
    const toolbar = page.getByRole('toolbar', { name: '选段工具' })
    await toolbar.getByRole('button', { name: '重新检测小释' }).waitFor()
    const saved = page.waitForResponse('**/annotations/highlight')
    await toolbar.getByRole('button', { name: '高亮', exact: true }).click()
    const group = await (await saved).json()
    assert.equal(group.text, selected)
    assert.equal(group.highlighted, true)
    assert.equal(group.color, 'yellow')
    assert.deepEqual(group.answers, [])
    const mark = page.locator('[data-page-number="1"] .yy-pdf-highlight i').first()
    await mark.waitFor()
    const button = name => page.getByRole('button', { name, exact: true })
    await button('高亮管理').click()
    await button('更改高亮颜色，当前为黄色').click()
    const changed = page.waitForResponse('**/annotations/highlight')
    await button('改为橙色').click()
    assert.equal((await (await changed).json()).color, 'orange')
    await page.reload()
    await read.click()
    await paper.dblclick()
    await text.waitFor()
    await mark.waitFor()
    assert.equal(await mark.evaluate(el => el.parentElement.dataset.color), 'orange')
    t.diagnostic('Bundled Python, Xiaoshi detection, PDF worker and persistent multi-color highlights work offline')
    await page.close()
    await delay(9000)
    assert.equal((await fetch(origin + '/api/yy/health').then(r => r.json())).app, 'yy-research')
    t.diagnostic('Closing the browser tab kept YY running')
    const logs = join(env.LOCALAPPDATA, 'YY-Research', 'Logs')
    const files = readdirSync(logs).filter(name => name.endsWith('.jsonl'))
    const records = files.flatMap(file => readFileSync(join(logs, file), 'utf8').trim().split('\n').map(JSON.parse))
    for (const service of ['host', 'orca', 'read', 'write', 'note', 'skills'])
      assert.ok(records.some(r => r.service === service), service)
    for (const service of ['read', 'write', 'note', 'skills'])
      assert.ok(records.some(r => r.service === service && r.event === 'worker.start'), service)
    assert.equal(new Set(records.filter(r => r.event === 'http.done' && r.requestId === trace).map(r => r.pid)).size, 2)
    assert.doesNotMatch(JSON.stringify(records), /测试论文|测试文献|测试笔记|测试技能|orca:\/\/pair|deviceToken/)
    t.diagnostic('Bundled gateways and all four Python services write local, correlated diagnostics')
  } finally {
    await browser.close()
  }
})
