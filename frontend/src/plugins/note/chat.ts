import { ArrowUp, BookOpenText, Bot, Cable, Check, Copy, LoaderCircle, Network, Plus, RefreshCw, Settings2, Square, SquarePen } from 'lucide'
import { openPluginSettings } from '../contract'
import { agentPrompts } from '../../shared/agent-prompts'
import { agentComposer, imageStrip, type ChatCommand, type ChatImage } from '../../shared/agent-composer'
import { chooseOption, commonCommands, commandResult, noteReadCommand, sessionAction, slash } from '../../shared/chat-commands'
import { answerContent } from '../../shared/answer-markdown'
import { noteClient, type Message } from './client'
import { createBot, detectBot, plug, selectionControls, streaming, watchBot, type Catalog } from './bot'
import { icon, tool } from './split'
import { changingMcp, refreshMcp, waitForMcp, watchMcp } from './mcp'
import { chatAutomation } from './automation'
import './chat.css'

type Notebook = {
  context(): Promise<string | undefined>
  refresh(): void
  open(path: string): void
  activity(busy: boolean, waiting: boolean): void
}

function div(name: string, ...content: (Node | string)[]) {
  const node = document.createElement('div')
  node.className = 'yn-' + name
  node.append(...content)
  return node
}

export function chatIntro() {
  const intro = div('intro')
  intro.innerHTML = '<svg viewBox="0 0 96 78" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 23v40c11-2 25-1 36 5 10-6 23-7 36-5V23" fill="var(--selected)"/>' +
    '<path d="M48 24C37 18 27 16 17 17v40c12-1 23 1 31 6 8-5 19-7 31-6V34M48 24v39"/>' +
    '<path d="M26 29q7 0 14 3m-14 6q7 0 14 3m-14 6 8 1M57 44l8-10 7 5"/>' +
    '<circle cx="56" cy="46" r="3" fill="var(--workspace)"/><circle cx="65" cy="33" r="3" fill="var(--workspace)"/>' +
    '<circle cx="72" cy="40" r="2.5" fill="var(--workspace)"/><path d="M72 5q0 12 12 12-12 0-12 12 0-12-12-12Q72 17 72 5Z" fill="var(--selected)"/></svg>' +
    '<strong>今天想整理什么？</strong><p>打开一篇笔记提炼要点，或让小记<br>把相关笔记整理成有出处的 Wiki。</p>'
  return intro
}

export function chatShortcuts() {
  const summary = tool('总结当前笔记', BookOpenText, true)
  summary.title = '在对话中总结右侧已保存的笔记，不修改原文'
  const wiki = tool('整理 Wiki', Network, true)
  wiki.dataset.guide = 'note-wiki'
  wiki.title = '汇总元数据、论文、方法和引用，在 Wiki 文件夹中生成或更新索引和主题页'
  const shortcuts = div('shortcuts', summary, wiki)
  return { summary, wiki, shortcuts }
}

export function createChat(root: HTMLElement, collapse: HTMLButtonElement, notebook: Notebook) {
  const controller = new AbortController()
  const client = noteClient(controller.signal)
  const prompts = agentPrompts('小记', controller.signal, body => client.command('/answer', body))
  const fresh = tool('新对话', SquarePen)
  const settings = tool('小记设置', Settings2)
  settings.onclick = () => openPluginSettings(root, 'note', 'xiaoji')
  const check = tool('重新检测小记', RefreshCw)
  check.className = 'yn-recheck'
  check.dataset.guide = 'note-recheck'
  const mcp = tool('连接 MCP', Cable)
  mcp.className = 'yn-mcp-toggle'
  fresh.className = 'yn-new'
  const automation = chatAutomation(controller.signal, notebook.refresh)
  const header = div('head', icon(Bot, 21), div('name', '小记'), check, plug(controller.signal), mcp, automation.button, fresh, settings, collapse)
  header.dataset.guide = 'note-toolbar'
  mcp.dataset.guide = 'note-mcp'
  automation.button.dataset.guide = 'note-automation'
  const intro = chatIntro()
  const log = div('log')
  log.setAttribute('role', 'log')
  log.setAttribute('aria-label', '小记对话')
  const scroll = div('scroll', intro, log)
  const {summary, wiki, shortcuts} = chatShortcuts()
  const input = document.createElement('textarea')
  input.rows = 2
  input.maxLength = 12000
  input.placeholder = '询问笔记，或描述整理需求…'
  input.setAttribute('aria-label', '给小记发消息')
  const send = tool('发送', ArrowUp)
  const stop = tool('停止', Square)
  const controls = selectionControls(update)
  controls.root.dataset.guide = 'note-model'
  input.dataset.guide = 'note-composer'
  const composer = agentComposer(input, {
    signal: controller.signal, change: update, error: info,
    localCommands: () => [
      { name: 'summary', description: '总结当前笔记' },
      { name: 'wiki', description: '整理 Wiki' },
      ...commonCommands, noteReadCommand,
      { name: 'mcp', description: '打开小记设置，管理 Note MCP' },
      ...(automation.diaryEnabled() ? [{ name: '日记', description: '用小记整理今天的科研日记' }] : []),
      ...(catalog?.markdown?.state === 'connected'
        ? [{ name: 'NoteDiscovery-markdown', description: '按科研笔记规范整理 Markdown' }] : []),
    ],
    async commands() {
      if (catalog?.state !== 'ready' || busy || checking) return []
      const { commands } = await client.json<{commands: ChatCommand[]}>('/commands', sessionParams())
      return commands ?? []
    },
  })
  const compose = div('compose', composer.tray, input, div('bar', composer.tools, controls.root, send, stop))
  const create = tool('创建小记', Plus, true)
  create.dataset.guide = 'note-create'
  const hint = div('hint', '正在检测小记…')
  const setup = div('setup', hint, create)
  const status = div('status')
  status.setAttribute('role', 'status')
  const foot = div('foot', status, setup, shortcuts, compose)
  root.append(header, automation.welcome, scroll, prompts.root, foot)

  let busy = false, sending = false, checking = false, stopping = false, accepted = false
  let catalog: Catalog | undefined
  let configuring = false
  let follow = true, timer = 0, sequence = 0
  let live: ReturnType<typeof message> | undefined
  scroll.onscroll = () => { follow = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 42 }
  function bottom() {
    if (follow) scroll.scrollTop = scroll.scrollHeight
  }
  const resize = new ResizeObserver(bottom)
  resize.observe(log)
  resize.observe(scroll)

  function update() {
    intro.hidden = !!log.childElementCount
    send.hidden = busy
    stop.hidden = !busy
    stop.disabled = stopping || !accepted
    const available = catalog?.state === 'ready' && !catalog.pendingDisconnect
    const ready = available && controls.ready()
    mcp.hidden = !available
    mcp.disabled = busy || checking || configuring || mcp.hasAttribute('aria-busy')
    fresh.disabled = busy || checking || configuring || changingMcp() || composer.busy()
    summary.disabled = wiki.disabled = fresh.disabled || !ready
    send.disabled = summary.disabled || (!input.value.trim() && !composer.images().length)
    composer.lock(checking || configuring)
    controls.root.hidden = !available
    if (available && !ready) hint.textContent = '之前的配置已不可用，请重新选择 Harness。'
    setup.hidden = ready || busy
    create.hidden = catalog?.state !== 'missing' && !catalog?.pendingDisconnect
    create.disabled = configuring
    status.hidden = !status.textContent
    status.classList.toggle('yn-working', busy && prompts.root.hidden)
    shortcuts.hidden = !ready || !prompts.root.hidden
    notebook.activity(busy, !prompts.root.hidden)
  }
  watchMcp(controller.signal, ({ state, pending, hint }) => {
    const connected = state === 'connected'
    const retry = state === 'unavailable' || state === 'conflict'
    const label = pending ? (pending === 'check' ? '正在检测 MCP' : pending === 'connect' ? '正在连接 MCP' : '正在断开 MCP')
      : retry ? '重新检测 MCP' : connected ? '断开 MCP' : '连接 MCP'
    if (pending) mcp.setAttribute('aria-busy', 'true')
    else mcp.removeAttribute('aria-busy')
    mcp.setAttribute('aria-pressed', String(connected && !hint))
    mcp.setAttribute('aria-label', label)
    mcp.title = pending ? label : hint ? hint + ' · ' + label
      : connected ? 'Note MCP 已连接，点击断开' : '连接 Note MCP，检索和阅读本机笔记'
    mcp.replaceChildren(icon(pending ? LoaderCircle : Cable, 16), 'MCP')
    mcp.onclick = () => refreshMcp(retry ? undefined : connected ? 'disconnect' : 'connect')
    update()
  })
  watchBot(controller.signal, bot => {
    catalog = bot
    header.dataset.ready = String(bot.state === 'ready' && !bot.pendingDisconnect)
    if (bot.state === 'ready') controls.show(bot)
    const pending = bot.pendingDisconnect
    if (bot.state === 'ready' && !pending) void refreshMcp()
    automation.detect(bot.state === 'ready' && !pending)
    hint.textContent = pending ? '创建时的临时配对尚未撤销。' :
      bot.state === 'missing' ? '创建专属 Bot 后即可整理笔记。' : bot.hint
    const label = pending ? '处理临时配对' : '创建小记'
    create.setAttribute('aria-label', label)
    create.title = label
    create.replaceChildren(icon(pending ? RefreshCw : Plus, 15), label)
    update()
  })
  async function detect() {
    check.disabled = true
    await detectBot()
    check.disabled = false
  }
  check.onclick = detect
  create.onclick = async () => {
    if (!catalog || configuring) return
    configuring = true
    update()
    try { await createBot(root, controller.signal, catalog) }
    finally { configuring = false; update() }
  }
  function info(text: string) {
    status.textContent = text
    update()
  }
  function fit() {
    input.style.height = 'auto'
    input.style.height = Math.min(144, input.scrollHeight) + 'px'
    update()
  }
  function link(target: string, label: string) {
    let path: string
    try { path = decodeURIComponent(target.split('#')[0]).replace(/^\.\//, '') } catch { return }
    if (!/\.md$/i.test(path) || /[\\:\x00-\x1f]/.test(path) ||
        path.split('/').some(part => !part || part.startsWith('.'))) return
    const open = document.createElement('button')
    open.type = 'button'
    open.className = 'yn-link'
    open.textContent = label || path
    open.title = '在右侧打开 ' + path
    open.onclick = () => notebook.open(path)
    return open
  }
  function message({ role, text, timestamp }: Message, partial = false, images?: ChatImage[]) {
    const answer = role === 'assistant'
    const content = div('text')
    const copy = tool('复制消息', Copy)
    const time = new Date(timestamp ?? Date.now()).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    const actions = div('meta', copy, time)
    const row = div(role)
    if (answer) row.append(div('speaker', icon(Bot, 18), '小记'))
    if (images?.length) row.append(imageStrip(images))
    row.append(content, actions)
    log.append(row)
    intro.hidden = true
    function render(value: string, final: boolean) {
      text = value
      actions.hidden = !final
      row.hidden = !text
      if (answer && final) {
        try { content.replaceChildren(answerContent(text, link)) } catch { content.textContent = text }
      } else content.textContent = text
      bottom()
    }
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(text)
        copy.replaceChildren(icon(Check, 14))
        window.setTimeout(() => copy.replaceChildren(icon(Copy, 14)), 1200)
      } catch { info('复制失败，请手动选择消息复制。') }
    }
    render(text, !partial)
    return { finish: (value: string) => render(value, true), append: (value: string) => render(text + value, false),
      replace: (value: string) => render(value, false) }
  }

  // Reattach after a reload or dropped stream. Never retry a send or an approval.
  function poll() {
    window.clearTimeout(timer)
    timer = window.setTimeout(resume, 1400)
  }
  async function resume() {
    if (sending || checking || controller.signal.aborted) return
    const current = ++sequence
    window.clearTimeout(timer)
    try {
      const state = await client.state()
      if (current !== sequence || controller.signal.aborted) return
      const finished = busy && !state.busy
      controls.restore(state)
      accepted = busy = state.busy
      if (!busy) stopping = false
      if (!busy || !live) {
        log.replaceChildren()
        for (const item of state.messages) message(item)
        live = busy ? message({ role: 'assistant', text: '' }, true) : undefined
      }
      live?.replace(state.live === false ? '' : state.snapshot || '')
      prompts.show(state.prompt || null)
      info(busy ? state.status || '小记正在处理…' : '')
      if (finished) notebook.refresh()
      if (busy) poll()
    } catch {
      if (current !== sequence || controller.signal.aborted) return
      info(busy ? '小记连接中断，正在重新获取进度…' : '暂时无法获取小记对话，请检查 Note 服务。')
      if (busy) poll()
    }
  }

  function sessionParams() {
    const selection = controls.selection()
    return { agent: selection && 'agent' in selection ? selection.agent : catalog?.agent }
  }

  function command(instruction: string) {
    const parsed = slash(instruction)
    if (!parsed) return false
    const {name, argument} = parsed
    if (!commonCommands.some(c => c.name === name) && !['summary','wiki','mcp'].includes(name) && !sessionAction(name)) {
      if (['日记', 'yy-agent-diary'].includes(name) && (argument || composer.images().length))
        throw Error('请单独输入日记命令。')
      return false
    }
    if (composer.images().length) throw Error('这条命令不接收图片，请先移除图片。')
    if (!['compact', 'model', 'effort', 'harness'].includes(name) && argument) throw Error('请单独输入 /' + name + '。')
    const clear = () => { if (input.value.trim() === instruction) input.value = ''; fit() }
    if (chooseOption(controls.root, name, argument)) { clear(); return true }
    if (sessionAction(name)) {
      checking = true
      info('正在执行命令…')
      void client.json<{ok: boolean}>('/commands', { ...sessionParams(), command: name, instructions: argument || undefined })
        .then(result => {
          if (!result.ok) throw Error('未能确认命令结果。')
          clear()
          info(commandResult(name))
        }).catch(error => info(error.message)).finally(() => { checking = false; update() })
    } else {
      clear()
      if (name === 'mcp') settings.click()
      else if (name === 'new' || name === 'clear') fresh.click()
      else void run(name === 'wiki' ? 'wiki' : 'summarize')
    }
    return true
  }
  async function run(action: 'chat' | 'summarize' | 'wiki') {
    const images = action === 'chat' ? composer.images() : []
    const instruction = action === 'chat' ? input.value.trim() || (images.length ? '请分析这些图片。' : '')
      : action === 'wiki' ? '整理 Wiki' : '总结当前笔记'
    if (!instruction || summary.disabled) return
    try { if (action === 'chat' && command(instruction)) return }
    catch (error) { return info((error as Error).message) }
    const stream = streaming(), selection = controls.selection()
    ++sequence
    checking = true
    info(waitForMcp() ? '正在确认 Note MCP 状态…' : '')
    let path
    try {
      await waitForMcp()
      if (controller.signal.aborted) return
      path = await notebook.context()
      if (action === 'summarize' && !path) throw Error('请先在右侧打开一篇笔记。')
    } catch (error) {
      checking = false
      info((error as Error).message)
      return
    }
    if (controller.signal.aborted) return
    checking = false
    accepted = false
    busy = sending = follow = true
    if (action === 'chat') {
      if (input.value.trim() === instruction) input.value = ''
      composer.setImages()
    }
    fit()
    message({ role: 'user', text: instruction }, false, images)
    live = message({ role: 'assistant', text: '' }, true)
    info('正在连接小记…')
    try {
      await client.send({ action, instruction, live: stream, selection, path: action === 'wiki' ? undefined : path,
        ...(images.length && { images }) }, event => {
        if (!accepted) { accepted = true; update() }
        if (stream && event.type === 'delta') live?.append(event.text)
        if (stream && event.type === 'snapshot') live?.replace(event.text)
        if (event.type === 'status') info(event.text)
        if (event.type === 'prompt') { prompts.show(event.prompt); update() }
        if (event.type === 'done') live?.finish(event.text)
        if (event.type === 'error') { live?.finish(event.detail); void detect() }
      })
      if (action !== 'summarize') notebook.refresh()
    } catch (error) {
      if (controller.signal.aborted) return
      const code = (error as {status?: number}).status
      if (!code || code === 409 || code >= 500) {
        sending = false
        info('正在核对小记任务状态…')
        void resume()
        return
      }
      live?.finish((error as Error).message)
    }
    busy = sending = stopping = false
    live = undefined
    prompts.clear()
    info('')
  }

  input.oninput = fit
  input.onkeydown = event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || busy) return
    event.preventDefault()
    void run('chat')
  }
  send.onclick = () => void run('chat')
  summary.onclick = () => void run('summarize')
  wiki.onclick = () => void run('wiki')
  stop.onclick = async () => {
    stopping = true
    prompts.suspend(true)
    info('正在停止…')
    try { await client.command('/stop') } catch {
      if (busy) { stopping = false; info('无法确认是否停止，请检查小记对话。') }
    } finally { prompts.suspend(false) }
  }
  fresh.onclick = async () => {
    ++sequence
    checking = true
    info('')
    try {
      await client.command('/new')
      log.replaceChildren()
      follow = true
      input.focus()
    } catch { info('暂时无法新建对话，请检查小记状态。') }
    checking = false
    update()
  }
  update()
  return {
    resume() {
      if (!catalog || catalog.state !== 'ready') void detect()
      else if (!catalog.pendingDisconnect && !busy) void refreshMcp()
      return resume()
    },
    busy: () => busy || checking || configuring || changingMcp(), hasDraft: () => !!input.value.trim() || !!composer.images().length || composer.busy(),
    dispose() {
      window.clearTimeout(timer)
      controller.abort()
      resize.disconnect()
      prompts.clear()
    },
  }
}
