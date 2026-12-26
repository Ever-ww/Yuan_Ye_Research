import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer, preview } from 'vite'
import { samplePDF } from '../fixtures/sample-pdf.mjs'

const python = resolve(import.meta.dirname, '../../.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
test('小释气泡独立发送、实时增量、翻页追问、收起、停止、重新生成、重试、取回、重置会话、重开和删除', {
  timeout: 100000, skip: !existsSync(python) && '运行 npm run setup:read 后验收',
}, async t => {
  const data = mkdtempSync(join(tmpdir(), 'yy-read-questions-'))
  let server, browser
  t.after(async () => {
    await browser?.close()
    await server?.close()
    rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  for (const key of Object.keys(process.env)) if (key.startsWith('YY_READ_')) delete process.env[key]
  process.env.YY_READ_DATA = data
  process.env.YY_READ_PORT = '0'
  process.env.YY_READ_ORCA_DISABLED = '1'
  const listen = { host: '127.0.0.1', port: 0, strictPort: false, hmr: false }
  if (process.env.YY_TEST_PREVIEW) server = await preview({ preview: listen })
  else {
    server = await createServer({ server: listen, cacheDir: join(data, 'vite'), logLevel: 'error' })
    await server.listen()
  }
  browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } })
  await returningUser(page)
  page.setDefaultTimeout(12000)
  const shot = async name => {
    if (process.env.YY_TEST_SHOTS) await page.screenshot({ path: '.cache/rq-' + name + '.png' })
  }
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('request', req => { if (!req.url().startsWith('http://127.0.0.1:') && /^https?:/.test(req.url())) errors.push('external request') })
  await page.route('**/api/orca/status*', route => route.fulfill({ json: { available: false } }))
  await page.route('**/api/note/read-notes/*', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/orca/diagnostics', route => route.fulfill({
    json: { desktop: { installed: true }, profile: 'local-default', agents: [] },
  }))
  await page.route('**/api/read/translate*', route => {
    errors.push('问答操作不应触发翻译')
    return route.abort()
  })
  const liveActions = []
  let connected = false, release, ready = true
  const connecting = new Promise(resolve => { release = resolve })
  await page.route('**/api/read/xiaoshi**', async route => {
    if (route.request().url().endsWith('/live')) {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON()
        liveActions.push(body)
        if (body.connect) await connecting
        connected = body.connect
      }
      return route.fulfill({ json: { connected } })
    }
    if (route.request().method() !== 'GET') errors.push('unexpected pairing')
    if (!ready) return route.fulfill({ json: { state: 'unavailable', hint: '暂时无法访问小释。' } })
    return route.fulfill({ json: { state: 'ready', agent: 'codex', model: 'demo', revision: 'rev', hint: '', paperContext: true } })
  })

  // Hold the last frame until the test explicitly completes it. The PDF,
  // selection and browser stream decoder are real. No messages leave the browser.
  await page.addInitScript(() => {
    const send = window.fetch.bind(window)
    const encoder = new TextEncoder()
    window.turns = []
    window.resets = []
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text } } })
    window.fetch = async (url, options) => {
      const path = new URL(url, location.href).pathname
      if (!path.includes('/annotations')) return send(url, options)
      const read = () => JSON.parse(sessionStorage.getItem(path.split('/annotations')[0]) || 'null')
      const save = group => sessionStorage.setItem(path.split('/annotations')[0], JSON.stringify(group))
      const group = read()
      if (path.endsWith('/annotations')) return Response.json(group ? [group] : [])
      const body = JSON.parse(options.body)
      if (path.endsWith('/reset-chat')) {
        window.resets.push(body)
        return Response.json({ reset: true })
      }
      if (path.endsWith('/delete')) {
        const answers = group.answers.filter(a => body.answerId && a.id !== body.answerId)
        const result = answers.length ? { ...group, answers } : null
        save(result)
        return Response.json(result)
      }
      if (!path.endsWith('/ask')) throw Error('unknown operation')
      window.turns.push(body)
      const stream = new ReadableStream({
        start(c) {
          const write = frame => c.enqueue(encoder.encode(JSON.stringify(frame) + '\n'))
          options.signal.addEventListener('abort', () => c.error(Error('aborted')), { once: true })
          write({ delta: '' })
          window.firstDelta = () => write({ delta: '第一段' })
          if (!window.holdDelta && !body.recover) window.firstDelta()
          window.fail = () => {
            write({ status: 502, detail: '本次回答失败' })
            c.close()
          }
          window.finish = answer => {
            const item = { question: body.question, answer, id: crypto.randomUUID(), created: '2026-12-14' }
            const result = { ...body.anchor, highlighted: false, color: 'yellow', answers: [...(group?.answers ?? []), item] }
            save(result)
            write({ group: result })
            c.close()
          }
        },
      })
      return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } })
    }
  })
  const button = name => page.getByRole('button', { name, exact: true })
  const row = page.getByRole('option', { name: 'Questions.pdf', exact: true })
  const bubble = page.locator('.rq-bubble:visible')
  const plug = bubble.locator('.rq-card header .rq-live')
  const realtime = (pressed, scope = plug) => scope.getByRole('button', {
    name: pressed ? '断开实时问答' : '连接实时问答', exact: true, pressed,
  })
  const expand = bubble.getByRole('button', { name: '放大', exact: true })
  const expanded = page.locator('.rq-bubble:modal')
  const input = bubble.locator('textarea')
  const answer = bubble.locator('.rq-answer')
  const pin = page.locator('.rq-pin:visible')
  const finish = async text => {
    await page.evaluate(text => window.finish(text), text)
    await button('发送问题').waitFor()
  }
  const ask = async text => {
    await input.fill(text)
    await input.press('Enter')
    await answer.getByText('第一段').waitFor()
  }
  await page.goto('http://127.0.0.1:' + server.httpServer.address().port)
  await button('Read').click()
  await button('上传文件').click({ trial: true })
  await page.locator('.rl-library input[type=file]').setInputFiles({
    name: 'Questions.pdf', mimeType: 'application/pdf', buffer: samplePDF(),
  })
  await row.dblclick()
  await page.locator('.textLayer').getByText('attention models.', { exact: true }).first().evaluate(el => {
    const range = document.createRange()
    range.selectNodeContents(el)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
  })
  await button('问一问小释').waitFor()
  await shot('tools')
  await button('问一问小释').click()
  const consent = page.getByRole('dialog', { name: '连接实时问答' })
  await consent.waitFor()
  assert.deepEqual(liveActions, [])
  assert.match(await consent.textContent(), /在本机运行命令/)
  await button('确认连接').click()
  await plug.getByRole('button', { name: '正在连接实时问答…', disabled: true }).waitFor()
  assert.ok(await input.evaluate(el => el === document.activeElement))
  assert.doesNotMatch(await bubble.innerText(), /PDF 路径|demo/)
  assert.equal(await bubble.getByRole('button', { name: '小释设置' }).count(), 0)
  assert.ok(await expand.isHidden(), '第一问发送前不显示阅读按钮')
  assert.ok(await bubble.locator('header strong + button[aria-label="重新检测小释"]').isVisible())
  assert.equal(await bubble.locator('.rq-compose .rq-live, .rt-mode-options').count(), 0)
  await input.fill('什么是注意力？')
  await input.press('Shift+Enter')
  await input.pressSequentially('Why?')
  assert.equal(await page.evaluate(() => window.turns.length), 0)
  await button('发送问题').click()
  assert.equal(await page.evaluate(() => window.turns.length), 0)
  release()
  await realtime(true).waitFor()
  const liveIcon = await realtime(true).locator('svg').innerHTML()
  assert.ok(liveIcon)
  assert.match(await realtime(true).getAttribute('title'), /实时问答已连接.*断开.*所有论文/)
  assert.doesNotMatch(await bubble.innerText(), /实时问答已连接|普通模式|实时模式|回答可能整段显示/)
  assert.deepEqual(liveActions, [{ connect: true }])
  await answer.getByText('第一段').waitFor()
  const turn = await page.evaluate(() => window.turns[0])
  assert.deepEqual(Object.keys(turn).sort(), ['anchor', 'question', 'revision'])
  assert.equal(turn.revision, 'rev')
  assert.equal(turn.anchor.text, 'attention models.')
  assert.equal(turn.question, '什么是注意力？\nWhy?')
  const response = '**注意力机制** 通过 $x^2$ 演示。\n\n|参数|说明|\n|---|---|\n|k|邻居数|\n\n~~~js\nx = 1\n~~~\n\n<img src="https://example.invalid/t"> ![图](https://example.invalid/b)'
  await finish(response)
  await answer.locator('.katex').first().waitFor()
  assert.equal(await answer.locator('strong').textContent(), '注意力机制')
  assert.equal(await answer.locator('td').last().textContent(), '邻居数')
  assert.match(await answer.locator('pre code').textContent(), /x = 1/)
  assert.equal(await answer.locator('img,script').count(), 0)
  await shot('answer')
  const overflows = await bubble.evaluate(box => {
    const header = box.querySelector('header')
    const prior = box.style.width
    const failed = []
    for (const width of [242, 280, 320, 355, 390, 394, 430, 434, 448, 460, 510]) {
      box.style.width = width + 'px'
      if (header.scrollWidth > header.clientWidth || header.offsetHeight > 76) failed.push(width)
    }
    box.style.width = prior
    return failed
  })
  assert.deepEqual(overflows, [], '小释工具栏在窄屏最多两行，所有按钮可见')
  assert.doesNotMatch(await bubble.innerText(), /PDF 路径|demo/)
  ready = false
  await button('重新检测小释').click()
  await bubble.getByText('暂时无法访问小释。').waitFor()
  assert.ok(await button('重新生成').isDisabled())
  ready = true
  await button('重新检测小释').click()
  await bubble.locator('.rq-issue').waitFor({ state: 'hidden' })
  assert.ok(await button('重新生成').isEnabled())
  await input.fill('保留追问草稿')
  await button('设置').click()
  await page.locator('#yy-settings').getByLabel('选择设置页面').selectOption({ label: 'Read' })
  await page.locator('#yy-settings details[data-provider=xiaoshi] summary').click()
  const xiaoshi = page.locator('#yy-settings details[data-provider=xiaoshi][open]')
  await xiaoshi.getByText(/模型 demo/).waitFor()
  await xiaoshi.getByText(/本机 PDF 路径/).waitFor()
  await realtime(true, xiaoshi).click()
  await realtime(false, xiaoshi).waitFor()
  await button('关闭设置').click()
  assert.equal(await input.inputValue(), '保留追问草稿')
  assert.notEqual(await realtime(false).locator('svg').innerHTML(), liveIcon)
  assert.match(await realtime(false).getAttribute('title'), /连接实时问答.*回答可能整段显示/)
  await realtime(false).click()
  await consent.getByText('取消').click()
  assert.deepEqual(liveActions, [{ connect: true }, { connect: false }])
  await button('复制回答').click()
  assert.equal(await page.evaluate(() => window.copied), response)
  assert.ok(await button('上一条问答').isDisabled())
  await ask('请再举个例子')
  await expand.click()
  await expanded.waitFor()
  assert.ok(await realtime(false).isVisible())
  await button('上一条问答').click()
  await answer.locator('strong').waitFor()
  await answer.evaluate(el => { window.historyNode = el.firstElementChild })
  await finish('第二次回答')
  assert.ok(await answer.evaluate(el => el.firstElementChild === window.historyNode))
  assert.match(await bubble.locator('nav').textContent(), /1 \/ 2/)
  await button('还原').click()
  assert.ok(await answer.evaluate(el => el.firstElementChild === window.historyNode))
  await button('收起').click()
  assert.equal(await pin.textContent(), '2')
  await button('放大').click()
  await pin.click()
  assert.match(await bubble.locator('nav').textContent(), /1 \/ 2/)
  await button('下一条问答').click()
  await answer.locator('p').waitFor()
  assert.equal(await answer.locator('p').textContent(), '第二次回答')
  await ask('停止后重试')
  await button('停止回答').click()
  await input.fill('尚未发送的追问')
  const reset = button('重置当前论文会话')
  const recover = button('重新获取已有回答')
  await reset.click()
  const confirmation = bubble.getByRole('alertdialog', { name: '重置当前论文会话' })
  await confirmation.getByText(/下次提问会新建会话.*原 Orca 聊天.*草稿.*保留.*小译不受影响/).waitFor()
  assert.ok(await button('发送问题').isDisabled())
  await confirmation.getByRole('button', { name: '取消' }).click()
  assert.ok(await button('发送问题').isEnabled())
  assert.deepEqual(await page.evaluate(() => window.resets), [])
  await reset.click()
  await page.keyboard.press('Escape')
  assert.ok(await confirmation.isHidden() && await reset.isVisible())
  await reset.click()
  const submissions = await page.evaluate(() => window.turns.length)
  await button('确认重置').click()
  await bubble.getByText(/已重置当前论文的小释会话/).waitFor()
  assert.ok(await reset.isHidden() && await recover.isHidden())
  assert.equal(await page.evaluate(() => window.turns.length), submissions)
  assert.deepEqual(await page.evaluate(() => window.resets), [{ revision: 'rev', confirm: true }])
  assert.equal(await input.inputValue(), '尚未发送的追问')
  assert.match(await bubble.locator('nav').textContent(), /3 \/ 3/)
  await button('重试').click()
  await answer.getByText('第一段').waitFor()
  assert.equal(await input.inputValue(), '尚未发送的追问')
  await button('停止回答').click()
  await button('取消本次提问').click()
  await input.press('Escape')
  assert.equal(await pin.textContent(), '2')
  await page.reload()
  await button('Read').click()
  await row.dblclick()
  await pin.click()
  await answer.locator('p').waitFor()
  assert.equal(await answer.locator('p').textContent(), '第二次回答')
  // Regenerate an older question with an unsent follow-up in the composer.
  const regenerate = button('重新生成')
  const draft = '这是还没发出的草稿'
  await input.fill(draft)
  await button('上一条问答').click()
  assert.match(await regenerate.getAttribute('title'), /本页问题.*保留原回答.*费用/)
  await page.evaluate(() => { window.holdDelta = true })
  await regenerate.click()
  await bubble.getByText('小释正在重新生成…').waitFor()
  await expand.click()
  await expanded.waitFor()
  await page.evaluate(() => { window.holdDelta = false; window.firstDelta() })
  await answer.getByText('第一段').waitFor()
  await button('还原').click()
  assert.ok(await button('停止回答').isVisible())
  assert.match(await bubble.locator('nav').textContent(), /3 \/ 3/)
  assert.ok(await regenerate.isHidden())
  assert.equal(await input.inputValue(), draft)
  await button('上一条问答').click()
  assert.ok(await regenerate.isDisabled())
  await regenerate.dispatchEvent('click')
  assert.deepEqual(await page.evaluate(() => window.turns), [turn])
  await button('下一条问答').click()
  await button('停止回答').click()
  await button('取消本次提问').click()
  await answer.locator('strong').waitFor()
  assert.match(await bubble.locator('nav').textContent(), /1 \/ 2/)
  await regenerate.click()
  await answer.getByText('第一段').waitFor()
  await page.evaluate(() => window.fail())
  await bubble.getByText('本次回答失败').waitFor()
  assert.match(await bubble.innerText(), /获取已有回答不会发送新消息。重试会重新提问，可能产生费用。/)
  await button('重试').click()
  await answer.getByText('第一段').waitFor()
  await page.evaluate(() => window.fail())
  await recover.click()
  await bubble.getByText('正在获取已有回答…').waitFor()
  assert.ok(await consent.isHidden() && await reset.isHidden())
  await page.evaluate(() => window.fail())
  await bubble.getByText('本次回答失败').waitFor()
  assert.equal(await answer.innerText(), '第一段')
  assert.equal(await input.inputValue(), draft)
  await recover.click()
  await bubble.getByText('正在获取已有回答…').waitFor()
  await finish('重新回答第一问')
  assert.equal(await input.inputValue(), draft)
  const retrieval = { ...turn, recover: true }
  assert.deepEqual(await page.evaluate(() => window.turns), [turn, turn, turn, retrieval, retrieval])
  assert.ok(await recover.isHidden() && await reset.isHidden())
  assert.match(await bubble.locator('nav').textContent(), /3 \/ 3/)
  assert.equal(await bubble.locator('h3').textContent(), turn.question)
  await button('收起').click()
  assert.equal(await pin.textContent(), '3')
  // A new browser session can view history without a prompt. Only a new
  // submission offers streaming. Cancellation must keep its draft unsent.
  await page.evaluate(() => sessionStorage.removeItem('yy.read.ordinary.ask'))
  await page.reload()
  await button('Read').click()
  await row.dblclick()
  await pin.click()
  await answer.locator('p').waitFor()
  assert.equal(await answer.locator('p').textContent(), '重新回答第一问')
  assert.ok(await consent.isHidden())
  await input.fill('保留草稿')
  await expand.click()
  await input.press('Enter')
  await consent.getByText('连接并发送').waitFor()
  await consent.getByRole('button', { name: '取消' }).click()
  assert.ok(await expanded.isVisible())
  await button('还原').click()
  assert.equal(await input.inputValue(), '保留草稿')
  assert.equal(await page.evaluate(() => window.turns.length), 0)
  assert.equal(await button('收起').innerText(), '收起')
  assert.ok(await button('收起').locator('svg').isVisible())
  const originalBox = await bubble.boundingBox()
  const deleteButton = button('删除问答')
  assert.ok(await deleteButton.locator('svg').isVisible())
  await deleteButton.click()
  const menu = bubble.locator('.rq-actions')
  const anchor = await deleteButton.boundingBox()
  const dropdown = await menu.boundingBox()
  assert.ok(dropdown.y >= anchor.y + anchor.height && dropdown.y < anchor.y + anchor.height + 10)
  assert.deepEqual(await bubble.boundingBox(), originalBox)
  await shot('delete-menu')
  await page.keyboard.press('Escape')
  assert.ok(await menu.isHidden() && await bubble.isVisible())
  await deleteButton.click()
  await input.click()
  assert.ok(await menu.isHidden())
  await deleteButton.click()
  await button('删除本组选段的全部问答').click()
  await menu.getByText('删除该选段的全部 3 条问答？').waitFor()
  await shot('delete-confirm')
  await button('取消').click()
  assert.match(await bubble.locator('nav').textContent(), /3 \/ 3/)
  await deleteButton.click()
  await button('删除本条问答').click()
  await button('确认删除').click()
  await answer.getByText('第二次回答').waitFor()
  await deleteButton.click()
  await button('删除本条问答').click()
  await button('确认删除').click()
  await answer.locator('strong').waitFor()
  assert.match(await bubble.locator('nav').textContent(), /1 \/ 1/)
  await page.emulateMedia({ colorScheme: 'dark' })
  for (const width of [1024, 768, 360, 320]) {
    await page.setViewportSize({ width, height: 720 })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const rect = await bubble.boundingBox()
    assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= width && rect.y >= 0 && rect.y + rect.height <= 721, JSON.stringify(rect))
    assert.ok(await bubble.locator('.rq-card').evaluate(el => el.scrollWidth <= el.clientWidth), '问答面板不应横向溢出')
    await regenerate.click({ trial: true })
    await shot('w' + width)
  }
  await expand.click()
  await expanded.waitFor()
  await shot('expanded-dark')
  await deleteButton.click()
  await button('删除本组选段的全部问答').click()
  await button('确认删除').click()
  await bubble.waitFor({ state: 'hidden' })
  assert.equal(await expanded.count(), 0)
  await button('设置').click({ trial: true })
  assert.equal(await pin.count(), 0)
  assert.deepEqual(liveActions, [{ connect: true }, { connect: false }])
  assert.deepEqual(errors, [])
})
