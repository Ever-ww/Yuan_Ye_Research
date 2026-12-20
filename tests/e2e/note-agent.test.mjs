import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'

const root = resolve(import.meta.dirname, '../..')
const note = 'http://127.0.0.1:6772'
const path = '论文/示例.md'
const event = (type, text) => JSON.stringify({ type, text }) + '\n'
const codex = {
  id: 'codex', model: 'demo', effort: 'low', models: [
    { id: 'demo', label: 'Demo', efforts: [{ id: 'low', label: 'Low' }] },
    { id: 'detail', label: 'Detail', efforts: [{ id: 'high', label: 'High' }] },
    { id: 'plain', label: 'Plain', efforts: [] },
  ],
}
const claude = {
  id: 'claude', model: 'haiku', models: [
    { id: 'haiku', label: 'Haiku', efforts: [] },
    { id: 'sonnet', label: 'Sonnet', efforts: [{ id: 'medium', label: 'Medium' }] },
  ],
}

test('小记分栏保护草稿，支持图片、命令、流式和 Harness、模型、思考强度联动，按需整理 Wiki', {
  timeout: 50000,
}, async t => {
  const [bundle] = await build({
    configFile: false, logLevel: 'silent',
    build: { write: false, lib: {
      entry: join(root, 'frontend/src/plugins/note/panel.ts'), name: 'yyNote', formats: ['iife'],
    } },
  })
  const script = bundle.output.find(file => file.type === 'chunk' && file.isEntry).code
  const styles = readFileSync(join(root, 'frontend/src/shell/style.css'), 'utf8') +
    bundle.output.filter(file => file.fileName.endsWith('.css')).map(file => file.source).join('\n')
  const errors = [], turns = [], answers = [], messages = [], commands = []
  const paper = { state: 'idle', completed: 0, revision: 0 }
  let frames = 0, resets = 0, stops = 0
  let restored

  // Keep the HTTP stream open until assertions on the partial answer finish.
  // This server owns a random port and never delegates to the real YY services.
  const server = createServer(async (req, res) => {
    const reply = (contentType, body) => res.writeHead(200, { 'content-type': contentType }).end(body)
    const json = body => reply('application/json', JSON.stringify(body))
    const route = new URL(req.url, origin).pathname
    if (req.method === 'GET') {
      if (route === '/') return reply('text/html; charset=utf-8', `<!doctype html>
        <link rel="stylesheet" href="/panel.css"><body class="yy-shell"><main class="workspace">
        <section class="plugin-panel" data-plugin="note"></section></main>
        <script src="/panel.js"></script><script>yyNote.mount(document.querySelector("section"), {})</script>`)
      if (route === '/panel.js') return reply('text/javascript; charset=utf-8', script)
      if (route === '/panel.css') return reply('text/css; charset=utf-8', styles)
      if (route === '/favicon.ico') return res.writeHead(204).end()
      if (route === '/api/yy/services/note') return json({ state: 'running', address: new URL(note).host })
      if (route === '/api/yy/services/write') return json({ state: 'stopped' })
      if (route === '/api/note/agent') return json({ messages, busy: false, ...restored })
      if (route === '/api/note/agent/mcp') return json({ state: 'connected' })
      if (route === '/api/note/agent/automation/activity') return json(paper)
      if (route === '/api/note/agent/automation') return json({
        initialized: true, bot: 'ready', papers: false, paper, diary: { state: 'ready', enabled: false, time: '22:00' },
      })
      if (route === '/api/note/agent/catalog') return json({
        state: 'ready', hint: '', purpose: '笔记助手', pendingDisconnect: false,
        markdown: { state: 'connected' },
        agent: codex.id, model: codex.model, effort: codex.effort, models: codex.models,
        agents: [codex, claude, { id: 'copilot', models: [] }],
      })
    }
    if (req.method === 'POST') {
      if (req.headers.origin !== origin || req.headers['x-yy-action'] !== '1') errors.push('missing same-origin guard')
      if (!req.headers['content-type']?.startsWith('application/json')) errors.push('missing JSON type')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks))
      if (route === '/api/note/agent/commands') {
        commands.push(body)
        return json(body.command ? { ok: true } : { commands: [
          { name: 'review', description: '检查笔记' }, { name: 'plan', description: '切换到计划模式' },
        ] })
      }
      if (route === '/api/note/agent/send') {
        if (typeof body.instruction !== 'string') errors.push('missing instruction')
        turns.push({ body, res })
        res.writeHead(200, { 'content-type': 'application/x-ndjson' })
        res.write(event('status', '正在整理') + event('delta', '检索到一篇论文'))
        return
      }
      if (route === '/api/note/agent/answer') {
        answers.push(body)
        return json({ ok: true })
      }
      if (route === '/api/note/agent/stop') {
        stops++
        turns.at(-1).res.end(JSON.stringify({ type: 'error', detail: '已停止' }) + '\n')
        return json({ ok: true })
      }
      if (route === '/api/note/agent/new') {
        resets++
        return json({ ok: true })
      }
    }
    errors.push(route)
    res.writeHead(404).end()
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({
    viewport: { width: 1440, height: 840 }, serviceWorkers: 'block', reducedMotion: 'reduce',
  })
  page.setDefaultTimeout(8000)
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin === origin) return route.continue()
    if (url.href === note + '/' && route.request().resourceType() === 'document') {
      frames++
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
        <textarea aria-label="笔记正文"></textarea><button>保存</button><output>0</output><div id="opened"></div>
        <script>
          let saved = true
          document.querySelector('textarea').oninput = () => { saved = false }
          document.querySelector('button').onclick = () => { saved = true }
          window.onmessage = event => {
            if (event.source !== parent || event.origin !== '${origin}') return
            if (event.data.type === 'yy:note:context' || event.data.type === 'yy:note:can-stop') {
              event.ports[0].postMessage(saved ? { saved, path: '${path}' } : { saved })
            }
            if (event.data.type === 'yy:note:refresh') {
              document.querySelector('output').value++
              event.ports[0]?.postMessage({ saved, path: '${path}' })
            }
            if (event.data.type === 'yy:note:open') document.querySelector('#opened').textContent = event.data.path
          }
        </script>` })
    }
    errors.push(url.href)
    return route.abort()
  })
  const button = name => page.getByRole('button', { name, exact: true }).first()
  const chat = page.locator('.yn-chat')
  const input = page.getByRole('textbox', { name: '给小记发消息' })
  const frame = page.locator('.yy-note-frame')
  const editor = page.frameLocator('.yy-note-frame').getByRole('textbox', { name: '笔记正文' })
  const separator = page.getByRole('separator', { name: '调整小记宽度' })
  const harness = chat.getByRole('combobox', { name: 'Harness', exact: true })
  const model = chat.getByRole('combobox', { name: '模型', exact: true })
  const effort = chat.getByRole('combobox', { name: '思考强度', exact: true })
  const log = page.getByRole('log')
  const partial = () => log.getByText('检索到一篇论文', { exact: false }).first().waitFor()
  await page.goto(origin)
  await editor.waitFor()
  await input.waitFor()
  await button('关闭流式输出').waitFor()
  await Promise.all([
    page.waitForResponse(origin + '/api/note/agent/catalog'), button('重新检测小记').click(),
  ])
  await harness.waitFor()
  assert.equal(await chat.getByText('本地笔记库').count(), 0)
  assert.equal(await chat.locator('#yn-workspace').count(), 0)
  assert.match(await harness.locator('option:checked').textContent(), /Codex/)
  assert.match(await model.locator('option:checked').textContent(), /Demo/)
  assert.match(await effort.locator('option:checked').textContent(), /Low/)
  assert.equal(await button('关闭流式输出').getAttribute('aria-pressed'), 'true')
  const left = await chat.boundingBox(), right = await frame.boundingBox()
  assert.ok(left.width > 0 && left.x + left.width <= right.x + 1 && right.width > 0)
  const [first, second, third] = await Promise.all([harness, model, effort].map(field => field.boundingBox()))
  assert.ok(first.x + first.width <= second.x + 1 && second.x + second.width <= third.x + 1)
  assert.ok(Math.max(first.y, second.y, third.y) < Math.min(first.y + first.height, second.y + second.height,
    third.y + third.height), '正常宽度下 Harness、模型和思考强度应依次排列在同一行')
  const handle = await separator.boundingBox()
  const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 90, y, { steps: 6 })
  await page.mouse.up()
  const resized = (await chat.boundingBox()).width
  assert.ok(resized > left.width + 50 && (await frame.boundingBox()).width < right.width - 50)
  await separator.press('ArrowLeft')
  assert.ok((await chat.boundingBox()).width < resized)
  await separator.press('ArrowRight')
  await editor.fill('不应随请求发送的笔记正文')
  await input.fill('解释这个实验')
  await button('收起小记').click()
  await button('展开小记').waitFor()
  assert.ok((await frame.boundingBox()).width > right.width + 100)
  await button('展开小记').click()
  assert.equal(await input.inputValue(), '解释这个实验')
  assert.ok(Math.abs((await chat.boundingBox()).width - resized) <= 2)
  assert.equal(await editor.inputValue(), '不应随请求发送的笔记正文')
  assert.equal(frames, 1)
  await button('总结当前笔记').click()
  await chat.getByText(/保存/).first().waitFor()
  assert.equal(turns.length, 0)
  await page.frameLocator('.yy-note-frame').getByRole('button', { name: '保存' }).click()
  await input.fill('解释这个实验')
  await input.press('Shift+Enter')
  await input.pressSequentially('补充依据')
  assert.equal(await input.inputValue(), '解释这个实验\n补充依据')
  assert.equal(turns.length, 0)
  await input.press('Enter')
  await partial()
  assert.equal(await input.inputValue(), '')
  assert.equal(turns.length, 1)
  assert.equal(turns[0].body.action, 'chat')
  assert.equal(turns[0].body.live, true)
  assert.deepEqual(turns[0].body.selection ?? {}, {})
  assert.ok(!('workspace' in turns[0].body))
  assert.equal(turns[0].body.instruction, '解释这个实验\n补充依据')
  assert.ok(!JSON.stringify(turns[0].body).includes('不应随请求发送'))
  await button('收起小记').click()
  assert.match(await button('展开小记').getAttribute('title'), /运行进度/)
  turns[0].res.write(event('delta', '，已找到依据。'))
  await button('展开小记').click()
  await log.getByText('检索到一篇论文，已找到依据。').waitFor()
  assert.equal(stops, 0)
  const unsafe = [
    '**论文结论**', '<img src="https://invalid.example/test" onerror="window.unsafe=true">',
    '![像素](https://invalid.example/image)', '[越界](../outside.md) [外链](https://invalid.example/test.md)',
    '[论文来源](论文/示例.md)',
  ].join('\n\n')
  turns[0].res.end(event('done', unsafe))
  await log.getByText('论文结论', { exact: true }).waitFor()
  assert.equal(await log.locator('img,script,iframe,a').count(), 0)
  assert.equal(await log.getByRole('button', { name: /越界|外链/ }).count(), 0)
  assert.equal(await page.evaluate(() => window.unsafe), undefined)
  await button('论文来源').click()
  await page.frameLocator('.yy-note-frame').getByText(path, { exact: true }).waitFor()
  await button('新对话').click()
  await log.getByText('论文结论').waitFor({ state: 'hidden' })
  assert.equal(resets, 1)
  await button('总结当前笔记').click()
  await partial()
  assert.equal(turns[1].body.action, 'summarize')
  assert.equal(turns[1].body.path, path)
  await button('停止').click()
  await button('新对话').click()
  assert.equal(stops, 1)
  const refreshCount = page.frameLocator('.yy-note-frame').locator('output')
  const beforeWiki = Number(await refreshCount.textContent())
  await button('整理 Wiki').click()
  await partial()
  assert.equal(turns[2].body.action, 'wiki')
  assert.ok(!('path' in turns[2].body))
  const prompt = card => turns[2].res.write(JSON.stringify({ type: 'prompt', prompt: card }) + '\n')
  const submit = label => Promise.all([
    page.waitForResponse(origin + '/api/note/agent/answer'), button(label).click(),
  ])
  prompt({ kind: 'approval', id: 'p1', title: '允许写入索引吗？', options: [
    { id: 'yes', label: '允许一次', intent: 'allow_once' },
    { id: 'no', label: '拒绝本次', intent: 'reject_once' },
  ] })
  await chat.getByText('允许写入索引吗？').waitFor()
  await button('收起小记').click()
  assert.match(await button('展开小记').getAttribute('title'), /待确认/)
  await button('展开小记').click()
  assert.equal(answers.length, 0)
  await submit('允许一次')
  assert.deepEqual(answers[0], { promptId: 'p1', optionId: 'yes' })
  prompt({ kind: 'question', id: 'p2', questions: [
    { id: 'q1', question: '选择主题', multiSelect: false, options: [{ id: 'table', label: '表格学习' }] },
  ] })
  await button('提交回答').waitFor()
  assert.ok(await button('提交回答').isDisabled())
  await chat.getByRole('radio', { name: '表格学习' }).check()
  await submit('提交回答')
  assert.equal(answers.length, 2)
  assert.deepEqual(answers[1], { promptId: 'p2', answers: [{ questionId: 'q1', optionIds: ['table'] }] })
  prompt(null)
  await button('提交回答').waitFor({ state: 'hidden' })
  messages.push({ role: 'user', text: '整理 Wiki' }, { role: 'assistant', text: '已整理关联笔记' })
  turns[2].res.end(event('done', '已整理关联笔记'))
  await log.getByText('已整理关联笔记').waitFor()
  await refreshCount.filter({ hasNotText: new RegExp('^' + beforeWiki + '$') }).waitFor()
  assert.equal(turns.length, 3)
  assert.equal(frames, 1)
  // A host that omitted the default effort should still show and send Bot defaults.
  restored = { agent: 'codex', model: 'demo' }
  await page.reload()
  await input.waitFor()
  await log.getByText('已整理关联笔记').waitFor()
  assert.ok(Math.abs((await chat.boundingBox()).width - resized) <= 2)

  // Missing terminal event: recover the server transcript without replaying the instruction.
  await input.fill('再核对一次')
  await button('发送').click()
  await partial()
  assert.deepEqual(turns[3].body.selection ?? {}, {})
  messages.push({ role: 'user', text: '再核对一次' }, { role: 'assistant', text: '核对完毕' })
  turns[3].res.end()
  await log.getByText('核对完毕').waitFor()
  assert.equal(turns.length, 4)

  await button('关闭流式输出').click()
  await button('开启流式输出').waitFor()
  await page.reload()
  await log.getByText('核对完毕').waitFor()
  await editor.waitFor()
  assert.equal(await button('开启流式输出').getAttribute('aria-pressed'), 'false')
  await input.fill('下一条草稿')
  await model.selectOption('detail')
  await effort.selectOption('high')
  await model.selectOption('plain')
  assert.equal(await effort.isDisabled(), true)
  assert.notEqual(await effort.inputValue(), 'high')
  await model.selectOption('detail')
  await effort.selectOption('high')
  assert.equal(await input.inputValue(), '下一条草稿')
  assert.equal(turns.length, 4)
  await button('总结当前笔记').click()
  await chat.getByRole('status').filter({ hasText: '正在整理' }).waitFor()
  assert.equal(turns.length, 5)
  assert.equal(turns[4].body.live, false)
  assert.deepEqual(turns[4].body.selection, { model: 'detail', effort: 'high' })
  assert.equal(turns[4].body.path, path)
  assert.equal(await log.getByText(/检索到一篇论文/).count(), 0)
  // Toggling mid-turn should only affect the next request, even if a snapshot arrives.
  await button('开启流式输出').click()
  await button('关闭流式输出').waitFor()
  turns[4].res.write(event('snapshot', '未完成的部分摘要') + event('status', '正在核对摘要'))
  await chat.getByRole('status').filter({ hasText: '正在核对摘要' }).waitFor()
  assert.equal(await log.getByText('未完成的部分摘要').count(), 0)
  turns[4].res.end(event('done', '完整摘要'))
  await log.getByText('完整摘要').waitFor()
  assert.equal(await input.inputValue(), '下一条草稿')

  // Switching providers must scope the options to the new harness, without
  // sending the draft, opening a new chat or changing the stream preference.
  const initialResets = resets, initialFrames = frames
  await harness.selectOption('claude')
  assert.match(await model.locator('option:checked').textContent(), /Haiku/)
  assert.equal(await model.locator('option[value=detail]').count(), 0)
  assert.ok(await effort.isDisabled())
  assert.notEqual(await effort.inputValue(), 'high')
  await model.selectOption('sonnet')
  assert.equal(await effort.locator('option[value=high]').count(), 0)
  await effort.selectOption('medium')
  assert.equal(await input.inputValue(), '下一条草稿')
  assert.equal(turns.length, 5)
  await input.press('Enter')
  await partial()
  assert.equal(turns.length, 6)
  assert.equal(turns[5].body.live, true)
  assert.equal(turns[5].body.instruction, '下一条草稿')
  assert.deepEqual(turns[5].body.selection, { agent: 'claude', model: 'sonnet', effort: 'medium' })
  turns[5].res.end(event('done', '切换后回复'))
  await log.getByText('切换后回复').waitFor()
  await harness.selectOption('codex')
  assert.equal(await model.locator('option[value=sonnet]').count(), 0)
  assert.equal(await model.inputValue(), 'demo')
  assert.equal(await effort.inputValue(), 'low')
  assert.equal(resets, initialResets)
  assert.equal(frames, initialFrames)

  await separator.press('Home')
  const minimum = await chat.boundingBox()
  for (const control of [harness, model, effort, button('关闭流式输出'), button('添加图片'), button('斜杠命令'), button('发送')]) {
    const box = await control.boundingBox()
    assert.ok(box && box.width > 0 && box.x >= minimum.x && box.x + box.width <= minimum.x + minimum.width + 1,
      '小记分栏缩到最窄时控件仍应可见')
  }
  await page.setViewportSize({ width: 560, height: 720 })
  await separator.waitFor({ state: 'hidden' })
  await input.fill('窄屏草稿')
  await button('收起小记').click()
  await editor.waitFor()
  await button('展开小记').click()
  assert.equal(await input.inputValue(), '窄屏草稿')
  // Reopening a non-default native chat must not redirect it back to Codex.
  restored = turns[5].body.selection
  await input.fill('')
  await page.reload()
  await log.getByText('核对完毕').waitFor()
  await harness.waitFor()
  assert.equal(await harness.inputValue(), 'claude')
  assert.equal(await model.inputValue(), 'sonnet')
  assert.equal(await effort.inputValue(), 'medium')
  assert.equal(turns.length, 6)
  await harness.selectOption('copilot')
  assert.equal(await model.inputValue(), '')
  assert.equal(await effort.inputValue(), '')
  assert.ok(await model.isDisabled() && await effort.isDisabled())
  await input.fill('使用默认模型')
  await input.press('Enter')
  await partial()
  assert.deepEqual(turns[6].body.selection, { agent: 'copilot' })
  turns[6].res.end(event('done', '默认配置回复'))
  await log.getByText('默认配置回复').waitFor()

  const menu = page.getByRole('listbox', { name: '斜杠命令' })
  await button('斜杠命令').click()
  for (const name of ['summary', 'wiki', 'mcp', 'NoteDiscovery-markdown', 'review', 'plan'])
    await menu.getByRole('option', { name: new RegExp('/' + name) }).waitFor()
  assert.deepEqual(commands.at(-1), { agent: 'copilot' })
  await menu.getByRole('option', { name: /\/plan/ }).click()
  assert.equal(await input.inputValue(), '/plan ')
  assert.equal(turns.length, 7)
  await input.press('Enter')
  await chat.getByRole('status').filter({ hasText: '已切换到计划模式' }).waitFor()
  assert.deepEqual(commands.at(-1), { agent: 'copilot', command: 'plan' })
  for (const command of ['/harness codex', '/model detail', '/effort high']) {
    await input.fill(command)
    await input.press('Enter')
    assert.equal(await input.inputValue(), '')
  }
  assert.equal(await harness.inputValue(), 'codex')
  assert.equal(await model.inputValue(), 'detail')
  assert.equal(await effort.inputValue(), 'high')
  assert.equal(turns.length, 7)

  const data = await page.evaluate(() => document.createElement('canvas').toDataURL('image/png').split(',')[1])
  const file = { name: '实验结果.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64') }
  const upload = async () => {
    const chooser = page.waitForEvent('filechooser')
    await button('添加图片').click()
    await (await chooser).setFiles(file)
    await button('移除图片 ' + file.name).waitFor()
  }
  await upload()
  await input.fill('/wiki ')
  await input.press('Enter')
  await chat.getByText(/这条命令不接收图片/).waitFor()
  assert.equal(turns.length, 7)
  await input.fill('')
  await button('发送').click()
  await partial()
  assert.equal(turns[7].body.instruction, '请分析这些图片。')
  assert.deepEqual(turns[7].body.images, [{ name: file.name, mimeType: file.mimeType, data }])
  assert.equal(await button('移除图片 ' + file.name).count(), 0)
  await log.getByRole('button', { name: '预览图片 ' + file.name }).waitFor()
  turns[7].res.end(event('done', '图片已分析'))
  await log.getByText('图片已分析').waitFor()

  await upload()
  await input.fill('/review')
  await menu.getByRole('option', { name: /\/review/ }).waitFor()
  await input.press('Enter')
  assert.equal(await input.inputValue(), '/review ')
  await input.pressSequentially('解释这张图')
  await input.press('Enter')
  await partial()
  assert.equal(turns[8].body.instruction, '/review 解释这张图')
  assert.deepEqual(turns[8].body.images, turns[7].body.images)
  turns[8].res.end(event('done', '检查完成'))
  await log.getByText('检查完成').waitFor()
  for (const [name, action] of [['summary', 'summarize'], ['wiki', 'wiki']]) {
    await input.fill('/' + name + ' ')
    await input.press('Enter')
    await partial()
    assert.equal(turns.at(-1).body.action, action)
    assert.ok(!('images' in turns.at(-1).body))
    turns.at(-1).res.end(event('done', name + '完成'))
    await log.getByText(name + '完成').waitFor()
  }
  const beforeNew = resets
  await input.fill('/new ')
  await input.press('Enter')
  await log.getByText('wiki完成').waitFor({ state: 'hidden' })
  assert.equal(resets, beforeNew + 1)
  assert.equal(turns.length, 11)
  assert.deepEqual(errors, [])
})
