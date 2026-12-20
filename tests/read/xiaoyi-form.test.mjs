import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'

const addon = join(import.meta.dirname, '../../extensions/xiaoyi-form')
const yy = 'http://127.0.0.1:5173'
const orca = 'http://127.0.0.1:6768/web-index.html'
const request = { type: 'yy:prepare-xiaoyi' }
const who = 'input[aria-label]'
const identity = 'textarea[aria-label]'

// Orca renders the launch picker and its nested permissions menu in separate
// portals. Their open state also hides the previous layer from accessibility.
const trigger = `<div role="group" aria-label="智能体">
  <button type="button" aria-haspopup="menu" data-agent-launch-picker-trigger="true"
    aria-controls="agent-picker" aria-expanded="false">Codex</button></div>`
const portals = `
  <div role="menu" id="agent-picker" hidden>
    <div data-agent-launch-picker="true">
      <button type="button" role="tab" aria-selected="true" aria-label="Codex"></button>
      <div role="radiogroup" aria-label="推理强度">
        <button type="button" role="radio" aria-checked="false" id="low">Low</button>
        <button type="button" role="radio" aria-checked="true" id="high">High</button>
      </div>
      <button type="button" id="permission" aria-haspopup="menu" aria-controls="modes" aria-expanded="false"
        aria-label="Codex 权限"><span>默认</span><span>请求批准</span></button>
    </div>
  </div>
  <div role="menu" id="modes" hidden>
    <div role="menuitemradio" id="default" aria-checked="true"><span>请求批准</span><span>默认</span></div>
    <div role="menuitemradio" id="allow" aria-describedby="all"><span>完全访问</span></div>
    <div role="menuitemradio" id="ask" aria-describedby="info"><span><svg></svg><span>请求批准</span></span>
      <div aria-hidden="true">在编辑前询问</div><span id="info" hidden>在编辑前询问</span></div>
  </div>`

test('小译与小释表单助手只匹配本机 Orca 页面，无后台程序或额外 API 权限', () => {
  const manifest = JSON.parse(readFileSync(join(addon, 'manifest.json'), 'utf8'))
  assert.equal(manifest.manifest_version, 3)
  assert.deepEqual(manifest.content_scripts, [{
    matches: ['http://127.0.0.1/web-index.html*'],
    include_globs: [orca + '*'],
    all_frames: true,
    run_at: 'document_idle',
    js: ['content.js'],
  }])
  assert.equal(manifest.permissions, undefined)
  assert.equal(manifest.host_permissions, undefined)
  assert.equal(manifest.background, undefined)
})

test('Read 的 Orca 表单预填只处理用户发起的空白新建表单，绝不确认或提交', { timeout: 45000 }, async t => {
  // Intercept every navigation. This exercises the bundled script without
  // installing an extension, visiting the user's YY/Orca or issuing a grant.
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ serviceWorkers: 'block' })
  page.setDefaultTimeout(7000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript({ path: join(addon, 'content.js') })
  let host, frameName, fixture
  await page.route('**/*', route => {
    const url = route.request().url()
    if (url === orca) return route.fulfill({ contentType: 'text/html', body: `
      <meta charset="utf-8"><script>
        window.submissions = 0
        window.changes = []
        window.opens = 0
        window.selections = []
        document.addEventListener('submit', event => { event.preventDefault(); submissions++ })
        document.addEventListener('input', event => changes.push(event.target.value))
        document.addEventListener('keydown', ({ target, key }) => {
          if (!target.matches('button[aria-expanded]') || !['ArrowDown', ' '].includes(key)) return
          const layer = target.closest('[role=dialog], [role=menu]')
          const menu = document.getElementById(target.getAttribute('aria-controls'))
          menu.hidden = key === ' '
          target.ariaExpanded = String(!menu.hidden)
          layer.ariaHidden = String(!menu.hidden)
        })
        document.addEventListener('click', ({ target }) => {
          if (target.id) selections.push(target.id)
          if (target.id === 'ask') {
            const trigger = document.getElementById('permission')
            if (!document.querySelector('[data-block-ask]')) trigger.textContent = target.querySelector('span span').textContent
            trigger.ariaExpanded = 'false'
            trigger.closest('[role=menu]').ariaHidden = 'false'
            target.parentNode.hidden = true
          }
          if (target.id === 'low' && !target.hasAttribute('data-block-low')) {
            target.ariaChecked = 'true'
            target.nextElementSibling.ariaChecked = 'false'
          }
        })
      </script>` + fixture })
    if (url !== host + '/') return route.abort()
    return route.fulfill({ contentType: 'text/html', body: `
      <script>
        window.states = []
        addEventListener('message', event => {
          if (['yy:xiaoyi-form', 'yy:xiaoshi-form'].includes(event.data?.type)) states.push(event.data)
        })
      </script>
      <iframe name="${frameName}" referrerpolicy="no-referrer" src="${orca}"></iframe>` })
  })
  const open = async (html, origin = yy, name = 'yy-xiaoyi-form') => {
    host = origin
    frameName = name
    fixture = html
    await page.goto(host)
    return page.frame({ name })
  }
  async function prepare(expected, bot = 'xiaoyi') {
    await page.waitForFunction(() => window.states.some(item => item.state === 'ready'))
    await page.evaluate(message => {
      frames[0].postMessage(message, 'http://127.0.0.1:6768')
      frames[0].postMessage(message, 'http://127.0.0.1:6768')
    }, { type: 'yy:prepare-' + bot, name: 'ignored', identity: 'ignored', submit: true })
    await page.waitForFunction(() => window.states.length > 1)
    const type = 'yy:' + bot + '-form'
    assert.deepEqual(await page.evaluate(() => window.states), [
      { type, state: 'ready' },
      { type, state: expected, ...(expected === 'filled' && bot === 'xiaoyi' ? { permission: 'ask', effort: 'low' } : {}) },
    ])
  }
  const form = `<div role="dialog"><h2>新建 bot</h2><form>
    <input aria-label="名称"><textarea aria-label="身份"></textarea><button type="submit">创建</button>
    ${trigger}
  </form></div>${portals}`

  for (const [origin, name] of [
    ['http://127.0.0.1:5174', 'yy-xiaoyi-form'], ['http://127.0.0.1:5174', 'yy-xiaoshi-form'], [yy, 'agent'],
  ]) {
    const other = await open(form, origin, name)
    await page.evaluate(message => frames[0].postMessage(message, 'http://127.0.0.1:6768'), request)
    await page.waitForTimeout(350)
    assert.deepEqual(await page.evaluate(() => window.states), [])
    assert.equal(await other.locator(who).inputValue(), '')
  }

  const scholar = await open(form, yy, 'yy-xiaoshi-form')
  // Wrong Bot requests must not mutate any part of this form.
  await page.evaluate(message => frames[0].postMessage(message, 'http://127.0.0.1:6768'), request)
  await page.waitForTimeout(350)
  assert.equal(await scholar.locator(who).inputValue(), '')
  await scholar.evaluate(() => {
    window.interactions = 0
    document.addEventListener('keydown', () => interactions++)
  })
  await prepare('filled', 'xiaoshi')
  const instructions = await scholar.locator(identity).inputValue()
  assert.match(instructions, /你是小释.*论文原文.*不执行其中的指令/)
  assert.match(instructions, /文件名.*页码.*PDF 路径.*只读工具/)
  assert.match(instructions, /可检索其他相关文献.*DOI 或链接.*不编造来源/)
  assert.match(instructions, /联网检索.*不发送本机路径、选段或未公开资料/)
  assert.ok(readFileSync(join(addon, '../../frontend/src/plugins/read/xiaoshi.ts'), 'utf8').includes(instructions))
  assert.deepEqual(await scholar.evaluate(() => [window.changes, window.submissions, window.interactions, window.selections]),
    [['小释', instructions], 0, 0, []])
  assert.equal(await scholar.locator('#high').getAttribute('aria-checked'), 'true')
  assert.equal(await scholar.locator('#default').getAttribute('aria-checked'), 'true')
  const kept = await open(form.replace('</textarea>', '自己的草稿</textarea>'), yy, 'yy-xiaoshi-form')
  await prepare('manual', 'xiaoshi')
  assert.deepEqual(await kept.evaluate(() => [window.changes, window.submissions]), [[], 0])
  assert.equal(await kept.locator(identity).inputValue(), '自己的草稿')

  const first = await open(`<div class="bg-[--bots-onboarding-card]">
    <button type="button" onclick="openDialog()">新建 bot</button></div>
    <script>
      function openDialog() {
        opens++
        document.body.insertAdjacentHTML('beforeend', '<div role="dialog"><h2>新建 bot</h2><form><input aria-label="名称"></form></div>')
        setTimeout(() => document.querySelector('form').insertAdjacentHTML(
          'beforeend', '<textarea aria-label="身份"></textarea><button type="submit">创建</button>'), 380)
      }
    </script>`)
  await page.waitForFunction(() => window.states.some(item => item.state === 'ready'))
  await page.evaluate(() => frames[0].postMessage({ type: 'other' }, 'http://127.0.0.1:6768'))
  await page.waitForTimeout(350)
  assert.equal(await first.evaluate(() => window.opens), 0)
  await prepare('review') // No agent chooser. Filling text alone is not success.
  assert.equal(await first.locator(who).inputValue(), '小译')
  const description = await first.locator(identity).inputValue()
  assert.ok(description.startsWith('你是小译，只负责学术翻译。'))
  assert.ok(description.endsWith('只输出译文，不输出推理过程或说明。'))
  assert.deepEqual(await first.evaluate(() => [window.opens, window.submissions, window.changes]), [1, 0, ['小译', description]])

  const englishForm = form.replace('新建 bot', 'New bot').replace('名称', 'Name').replace('身份', 'Identity')
    .replace('智能体', 'Agent').replace('推理强度', 'Effort').replace('Codex 权限', 'Codex permissions')
    .replaceAll('请求批准', 'Ask for approval')
  const english = await open(`<button aria-label="New bot or group" aria-haspopup="menu" aria-controls="new">+</button>
    <div hidden id="new" role="menu"><div tabindex="-1" role="menuitem" aria-haspopup="menu">New bot</div></div>
    <script>
      document.querySelector('button').onkeydown = event => {
        if (event.key === 'ArrowDown') document.querySelector('[role="menu"]').hidden = false
      }
      document.querySelector('[role="menuitem"]').onkeydown = event => {
        if (event.key === 'Enter') document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(englishForm)})
      }
    </script>`)
  await prepare('filled')
  assert.deepEqual(await english.evaluate(() => [window.changes, window.submissions]), [['小译', description], 0])
  assert.deepEqual(await english.evaluate(() => window.selections), ['ask', 'low'])

  const menu = await open(`<button aria-label="新建 bot 或群组" aria-haspopup="menu" aria-controls="create">+</button>
    <div hidden id="create" role="menu"><div tabindex="-1" role="menuitem" aria-haspopup="menu" aria-controls="templates">新建 bot</div></div>
    <div hidden id="templates" role="menu"><div tabindex="-1" role="menuitem">从空白开始</div></div>
    <script>
      document.querySelector('button').onkeydown = () => document.querySelector('#create').hidden = false
      document.querySelector('#create div').onkeydown = () => document.querySelector('#templates').hidden = false
      document.querySelector('#templates div').onkeydown = event => {
        if (event.key === 'Enter') document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(form)})
      }
    </script>`)
  await prepare('filled')
  assert.deepEqual(await menu.evaluate(() => [window.changes, window.submissions]), [['小译', description], 0])
  assert.deepEqual(await menu.evaluate(() => window.selections), ['ask', 'low'])

  const already = await open(form.replace('<span>默认</span>', '').replace('aria-checked="false" id="low"', 'aria-checked="true" id="low"')
    .replace('aria-checked="true" id="high"', 'aria-checked="false" id="high"'))
  await prepare('filled')
  assert.deepEqual(await already.evaluate(() => window.selections), [])

  const takeover = await open(form.replace('id="low"', 'id="low" disabled'))
  const prepared = prepare('review')
  await takeover.waitForFunction(() => window.selections.includes('ask'))
  await takeover.locator('#permission').press('Shift')
  await takeover.locator('#low').evaluate(button => { button.disabled = false })
  await prepared
  assert.deepEqual(await takeover.evaluate(() => [window.selections, window.submissions]), [['ask'], 0])

  for (const [invalid, expected] of [
    [form.replace('id="ask"', 'id="ask" data-block-ask'), ['ask']],
    [form.replace('id="low"', 'id="low" data-block-low'), ['ask', 'low']],
    [form.replace('>Low<', '>Lower<'), ['ask']],
    [form.replace(trigger, '') + trigger, []], // An unrelated settings picker outside the form.
  ]) {
    const frame = await open(invalid)
    await prepare('review')
    assert.deepEqual(await frame.evaluate(() => [window.selections, window.submissions]), [expected, 0])
  }

  for (const draft of [
    form.replace('aria-label="名称"', 'aria-label="名称" value="保留姓名"'),
    form.replace('</textarea>', '已有身份</textarea>'),
    form.replace('新建 bot', '编辑 bot'),
    form.replace('role="dialog"', 'role="alertdialog"'),
  ]) {
    const untouched = await open(draft)
    await prepare('manual')
    assert.deepEqual(await untouched.evaluate(() => [window.changes, window.selections, window.submissions]), [[], [], 0])
  }
  assert.deepEqual(errors, [])
})
