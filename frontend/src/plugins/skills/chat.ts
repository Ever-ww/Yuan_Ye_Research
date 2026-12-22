import { ArrowUp, Bot, Compass, FileText, GitBranch, Globe, History, PanelLeftClose, Pencil, Play,
  Settings2, Square, SquarePen, SteeringWheel, X } from 'lucide'
import { openPluginSettings } from '../contract'
import { agentComposer, type ChatCommand } from '../../shared/agent-composer'
import { agentPrompts } from '../../shared/agent-prompts'
import { icon, tool } from '../../shared/bot-tools'
import { chooseOption, commandResult, commonCommands, noteReadCommand, sessionAction, slash } from '../../shared/chat-commands'
import { searchLocal } from './api'
import { bot, client, setup, type Draft, type Request, type Snapshot } from './chat-bot'
import { chatLog, repositories } from './chat-log'
import { box, el, message } from './ui'
import '../../shared/side-chat.css'
import './chat.css'

export { mountBotSettings } from './chat-bot'
type Search = (query: string, repos?: string[], session?: string) => void
// Check before building a local catalog URL or showing the user's message.
const credential = /orca:(?:\/\/|%2f)|#pairing=|(?:github_pat_|gh[pousr]_)[\w-]{8,}/i
const privateInput = '消息或附件中含有 GitHub Token 或 Orca 配对链接，请移除后重试。'

export function mountChat(root: HTMLElement, onSearch: Search) {
  const lifecycle = new AbortController()
  const { signal } = lifecycle
  let session = '', run = '', busy = false, lock = true, ready = false, steering = false, stopped = false
  let defaultAgent = '', following = true, timer = 0
  let current = '', file: Draft['attachment']
  const queue: Request[] = []
  const drafts = new Map<string,Draft>()
  const api = () => client(signal, session)
  const notify = (text: string) => { status.textContent = text; update() }
  const prompts = agentPrompts('小技',signal,async (body,id) => {
    await api().json('/answer', { ...body, run:id })
  })
  const panel = box('yn-chat ys-chat')
  const controls = bot.selectionControls(update)
  const hint = box('yn-hint','正在检测小技…')
  const {refresh, create} = setup(root,signal,catalog => {
    ready = catalog.state === 'ready' && !catalog.pendingDisconnect
    input.dataset.ready = String(ready)
    input.dataset.guide = 'skills-question'
    defaultAgent = catalog.agent || ''
    hint.textContent = catalog.pendingDisconnect ? '临时配对尚未撤销。'
      : ready ? '请重新选择可用的 Harness。' : catalog.hint
    if (ready) controls.show(catalog)
    update()
  })
  const history = tool('对话历史',History)
  const fresh = tool('新对话',SquarePen)
  const settings = tool('小技设置',Settings2)
  const collapse = tool('收起小技',PanelLeftClose)
  collapse.dataset.guide = 'skills-collapse'
  fresh.className = 'yn-new'
  settings.onclick = () => openPluginSettings(root, 'skills','xiaoji')
  collapse.onclick = () => root.dispatchEvent(new CustomEvent('yy-skills-collapse',{bubbles:true}))
  const header = box('yn-head', icon(Bot,21), box('yn-name','小技'), refresh, bot.plug(signal), fresh, history, settings, collapse)
  const intro = box('yn-intro',icon(Compass,62),el('strong','','想找什么科研技能？'),
    el('p','','描述任务和使用条件，小技会查找候选技能，比较依赖并给出推荐理由。'))
  const log = chatLog({
    info: notify,
    find: repo => onSearch(repo,[repo],session),
    quote(text) {
      input.value = text.slice(0,1800).replace(/^/gm,'> ') + '\n\n' + input.value
      fit(); input.focus()
    },
    fork(op,index,previous) {
      if (busy || lock || queue.length) return notify('请等待本轮任务和队列完成。')
      void change('/'+op,{ index },previous)
    },
  })
  const scroll = box('yn-scroll',intro,log.root)
  const github = tool('搜索 GitHub',GitBranch,true)
  const web = tool('联网搜索',Globe,true)
  const shortcuts = box('yn-shortcuts', github, web)
  const input = el('textarea')
  input.rows = 2
  input.maxLength = 12000
  input.placeholder = '描述你需要的技能…'
  input.setAttribute('aria-label','给小技发消息')
  create.dataset.guide = 'skills-create'
  settings.dataset.guide = 'skills-chat-settings'
  const send = tool('发送', ArrowUp)
  const stop = tool('停止', Square)
  const steer = tool('补充到当前任务（Steer）',SteeringWheel)
  const status = box('yn-status')
  status.setAttribute('role','status')
  const sessionParams = () => ({ agent:controls.selection()?.agent || defaultAgent })
  const composer = agentComposer(input, {
    signal, change:update, error:notify,
    localCommands: () => [{name:'github',description:'搜索 GitHub 科研技能'},
      {name:'web',description:'联网搜索技能'}, ...commonCommands, noteReadCommand],
    async commands() {
      if (!ready || !session || busy || lock) return []
      return (await api().json<{commands: ChatCommand[]}>('/commands',sessionParams())).commands
    },
  })
  const attach = tool('添加文本附件',FileText)
  const picker = el('input')
  picker.type = 'file'
  picker.accept = '.txt,.md,.tex,.csv,.json'
  picker.hidden = true
  attach.title = '附加 TXT、Markdown、TeX、CSV 或 JSON，正文会发送给所选模型'
  attach.onclick = () => picker.click()
  const remove = tool('移除附件', X)
  const filename = el('span')
  const fileBar = box('ys-attachment',icon(FileText,15), filename, remove)
  remove.onclick = () => { file = undefined; update() }
  picker.onchange = async () => {
    const selected = picker.files?.[0]
    picker.value = ''
    if (!selected) return
    if (!/\.(txt|md|tex|csv|json)$/i.test(selected.name) || selected.name.length > 128 || selected.size > 128000)
      return notify('请选择不超过 32000 字的文本附件。')
    lock = true
    update()
    try {
      const content = new TextDecoder('utf-8',{fatal:true}).decode(await selected.arrayBuffer())
      if (!content.trim() || content.length > 32000 || content.includes('\0')) throw Error()
      file = {name:selected.name,content}
    } catch { notify('无法读取附件，请检查是否为 UTF-8 文本且不超过 32000 字。') }
    finally { lock = false; update() }
  }
  composer.tools.append(attach,picker)
  const compose = box('yn-compose',composer.tray,fileBar,input,
    box('yn-bar',composer.tools,controls.root,steer,send,stop))
  const pending = box('ys-queue')
  const help = box('yn-setup',hint,create)
  const foot = box('yn-foot',status,help,shortcuts,pending,compose)
  panel.append(header,scroll,prompts.root,foot)
  root.append(panel)

  function bottom() { if (following) scroll.scrollTop = scroll.scrollHeight }
  const resize = new ResizeObserver(bottom)
  resize.observe(log.root)
  resize.observe(scroll)
  scroll.onscroll = () => { following = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 45 }
  function draft(): Draft { return {instruction:input.value, images:composer.images(), attachment:file} }
  function nonempty(value: Draft) { return !!(value.instruction.trim() || value.images.length || value.attachment) }
  function fill(item?: Draft) {
    input.value = item?.instruction || ''
    composer.setImages(item?.images)
    file = item?.attachment
    fit()
  }
  function fit() {
    input.style.height = 'auto'
    input.style.height = Math.min(150, input.scrollHeight) + 'px'
    update()
  }
  function update() {
    if (signal.aborted) return
    const configured = ready && controls.ready()
    const editing = composer.busy() || lock
    const available = configured && session && !editing
    const hasInput = nonempty(draft())
    const waiting = !prompts.root.hidden
    intro.hidden = !!log.root.childElementCount
    stop.hidden = !busy
    stop.disabled = !run || stopped || lock
    steer.hidden = !busy || !steering || waiting || !input.value.trim()
    steer.disabled = editing || !!file || !!composer.images().length || stopped
    send.hidden = busy && !hasInput
    send.disabled = !available || !hasInput || stopped
    send.title = busy || queue.length ? '加入队列' : '发送'
    send.setAttribute('aria-label',send.title)
    controls.root.hidden = !ready
    fresh.disabled = history.disabled = busy || editing || !!queue.length
    help.hidden = configured || busy
    shortcuts.hidden = !configured || busy || waiting || !!queue.length
    github.disabled = web.disabled = !available
    status.hidden = !status.textContent
    status.classList.toggle('yn-working',busy && !waiting && !stopped)
    composer.lock(lock)
    attach.disabled = editing
    input.readOnly = lock
    fileBar.hidden = !file
    filename.textContent = file?.name || ''
    root.dataset.unsaved = String(hasInput || !!queue.length || drafts.size > 0 || busy || composer.busy())
    root.dataset.waiting = String(waiting)
  }
  function renderQueue() {
    pending.replaceChildren()
    if (queue.length && !busy) {
      const play = tool('继续队列',Play,true)
      play.disabled = !session
      play.onclick = () => { if (session && !lock && !busy && ready) void start(queue.shift()!) }
      pending.append(play)
    }
    for (const [index,item] of queue.entries()) {
      const edit = tool('重新编辑',Pencil)
      const cancel = tool('取消排队',X)
      const label = el('span','',item.instruction)
      label.title = item.instruction
      edit.onclick = () => {
        if (lock || composer.busy()) return
        if (nonempty(draft())) return notify('请先处理输入框里的草稿。')
        queue.splice(index,1)
        renderQueue(); fill(item); input.focus()
      }
      cancel.onclick = () => { queue.splice(index,1); renderQueue(); update() }
      pending.append(box('ys-queued',String(index+1),label,edit,cancel))
    }
    pending.hidden = !queue.length
  }

  function show(state: Snapshot, initial = false) {
    if (signal.aborted) return
    if (session && state.session !== session && queue.length) {
      busy = false
      session = ''
      renderQueue()
      notify('原会话已失效，队列已暂停。请复制保留的内容再新建对话。')
      return
    }
    const first = !session
    session = state.session
    busy = state.busy
    run = state.run || ''
    steering = !!state.steer
    if (initial) {
      controls.reset(state.selection)
      fill(drafts.get(session))
      drafts.delete(session)
      following = true
    }
    prompts.show(state.prompt || null, run)
    log.root.replaceChildren()
    let query = '', results: string[] = []
    state.messages.forEach(m => {
      log.row(m)
      if (m.role === 'user') {
        query = m.steer ? (query + ' ' + m.text).trim() : m.text
        results = []
      } else if (!m.failed) results = repositories(m.text)
    })
    current = query
    if (busy && state.live && (state.snapshot || state.tools?.length))
      log.row({role:'assistant',text:state.snapshot || '',timestamp:Date.now(),tools:state.tools},undefined,true)
    notify(state.status || '')
    if ((initial || !busy) && (!first || query)) onSearch(query, results, session)
    bottom()
  }

  async function change(path: string, body?: object, previous?: string, target = session) {
    if (signal.aborted) return
    lock = true
    update()
    try {
      const state = await client(signal,target).json<Snapshot>(path,body)
      if (session && nonempty(draft())) drafts.set(session,draft())
      show(state,true)
      if (previous) { input.value = previous; fit() }
      if (busy) poll()
      input.focus()
    } catch (error) { notify(message(error)) }
    finally { lock = false; update() }
  }
  fresh.onclick = () => { void change('/new',{}) }
  history.onclick = async () => {
    lock = true; update()
    try {
      const state = await api().json<Snapshot>('')
      if (signal.aborted) return
      const menu = el('dialog','ys-history')
      menu.setAttribute('aria-label','小技对话历史')
      const close = tool('关闭',X)
      close.onclick = () => menu.close()
      menu.onclose = () => menu.remove()
      menu.append(box('ys-history-head',el('strong','','小技对话'),close))
      for (const item of state.sessions) {
        const button = el('button','ys-session',item.title)
        button.type = 'button'
        if (item.id === session) button.setAttribute('aria-current','true')
        if (item.waiting || item.busy) button.append(el('small','',item.waiting?'待确认':'执行中'))
        button.onclick = () => { menu.close(); void change('',undefined,undefined,item.id) }
        menu.append(button)
      }
      panel.append(menu)
      menu.showModal()
    } catch (error) { notify(message(error)) }
    finally { lock = false; update() }
  }

  function poll() {
    clearTimeout(timer)
    timer = window.setTimeout(async () => {
      if (signal.aborted) return
      try {
        const state = await api().json<Snapshot>('')
        show(state)
        if (busy) poll()
        else {
          stopped = false
          prompts.suspend(false)
          renderQueue(); update()
        }
      } catch (error) {
        if ((error as {status?:number}).status === 404) {
          busy = stopped = false
          session = run = ''
          prompts.clear()
          renderQueue()
          notify('原会话已失效，请保留草稿并新建对话。')
          return
        }
        notify('连接中断，正在核对任务进度…')
        poll()
      }
    },1200)
  }
  async function start(item: Request) {
    if (!session || signal.aborted) return
    busy = following = true
    steering = stopped = false
    run = ''
    current = item.instruction
    renderQueue()
    log.row({role:'user',text:item.instruction,timestamp:Date.now(),file:item.attachment?.name},item.images)
    const live = log.row({role:'assistant',text:'',timestamp:Date.now()},undefined,true)
    notify('正在检索本地技能…')
    onSearch(current,[],session)
    let ok = false
    try {
      const rows = await searchLocal(current).catch(() => [])
      if (signal.aborted) return
      const sources = [...new Set(rows.map(r=>r.repo).filter(s=>/^[\w-]{1,39}\/[\w.-]{1,100}$/.test(s)))]
      notify('正在连接小技…')
      await api().send({...item,sources}, event => {
        if (signal.aborted) return
        if (event.type === 'accepted') run = event.id
        if (event.type === 'status') status.textContent = event.text
        if (event.type === 'delta' && item.live) live.append(event.text)
        if (event.type === 'tool' && item.live) live.activity(event.tool)
        if (event.type === 'prompt') prompts.show(event.prompt,run)
        if (event.type === 'steer') steering = event.ready
        if (event.type === 'error') live.finish(event.detail,true)
        if (event.type === 'done') {
          live.finish(event.text)
          ok = true
          onSearch(current,repositories(event.text),session)
        }
        update()
      })
    } catch (error) {
      const code = (error as {status?:number}).status
      if (signal.aborted) return
      if (!code || code >= 500 || code === 409) {
        notify('未收到完整回复，正在核对任务状态…')
        poll()
        return
      }
      // A validation error created no server messages. Rebuild from the
      // authoritative history so later Branch/Rewind indices stay correct.
      try { show(await api().json<Snapshot>('')) }
      catch { live.finish(message(error),true) }
      busy = stopped = steering = false
      run = ''
      renderQueue()
      notify(message(error))
      return
    }
    if (signal.aborted) return
    const continueQueue = queue.length && ok && !stopped
    busy = stopped = steering = false
    run = ''
    prompts.clear()
    prompts.suspend(false)
    if (continueQueue) return void start(queue.shift()!)
    renderQueue()
    notify(queue.length ? '队列已暂停，请核对后继续。' : '')
  }
  stop.onclick = async () => {
    stopped = true
    prompts.suspend(true)
    notify('正在停止…')
    try { await api().json('/stop',{run}) }
    catch (error) {
      if (busy) { stopped = false; prompts.suspend(false); notify(message(error)) }
    }
  }
  steer.onclick = async () => {
    const instruction = input.value.trim()
    if (credential.test(instruction)) return notify(privateInput)
    const turn = run
    lock = true; update()
    try {
      await api().json('/steer',{run:turn,instruction})
      if (input.value.trim() === instruction) fill()
      if (busy && turn === run) {
        current += ' ' + instruction
        const response = log.root.lastElementChild
        log.row({role:'user',text:instruction,timestamp:Date.now(),steer:true})
        if (response) log.root.append(response)
        onSearch(current,[],session)
      } else if (!busy) show(await api().json<Snapshot>(''))
    } catch (error) { notify(message(error)) }
    finally { lock = false; update() }
  }

  async function submit() {
    if (send.disabled || !session || lock) return
    const value = draft()
    let instruction = value.instruction.trim()
    if ([instruction,value.attachment?.content,value.attachment?.name].some(t => t && credential.test(t)))
      return notify(privateInput)
    if (instruction.length > 12000) return notify('请将问题缩短至 12000 字以内。')
    const cmd = slash(instruction)
    if (cmd && (commonCommands.some(c=>c.name===cmd.name) || sessionAction(cmd.name))) {
      if (value.images.length || file) return notify('此命令不能携带附件。')
      if (busy || queue.length) return notify('请等待任务和队列完成后再执行会话命令。')
      try {
        if (chooseOption(controls.root,cmd.name,cmd.argument)) { fill(); return }
        if (sessionAction(cmd.name)) {
          lock = true
          notify('正在执行命令…')
          await api().json('/commands',{...sessionParams(),command:cmd.name,instructions:cmd.argument || undefined})
          fill()
          notify(commandResult(cmd.name))
        } else if (!cmd.argument) { fill(); await change('/new',{}) }
        else notify('请单独输入 /' + cmd.name + '。')
      } catch (error) { notify(message(error)) }
      finally { lock = false; update() }
      return
    }
    if (cmd && ['github','web'].includes(cmd.name)) {
      if (!cmd.argument) return notify('请在命令后填写需求。')
      instruction = (cmd.name === 'github' ? '搜索 GitHub：' : '联网搜索：') + cmd.argument
    }
    if (queue.length >= 12) return notify('队列已满，请等待任务完成或取消排队。')
    const item = {...value, instruction:instruction || '请根据附件推荐科研技能。',live:bot.streaming(),selection:controls.selection()}
    fill()
    if (busy || queue.length) {
      queue.push(item); renderQueue(); update()
    } else await start(item)
  }
  function shortcut(name: string) {
    const typed = input.value.trim().replace(/^\/(?:github|web)\s*/i,'')
    input.value = '/' + name + ' ' + typed
    input.focus()
    fit()
  }
  github.onclick = () => shortcut('github')
  web.onclick = () => shortcut('web')
  input.oninput = fit
  input.onkeydown = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault()
      void submit()
    }
  }
  send.onclick = () => void submit()
  renderQueue(); update()
  void bot.detectBot()
  void change('')
  return () => {
    clearTimeout(timer)
    resize.disconnect()
    lifecycle.abort()
    panel.remove()
    delete root.dataset.unsaved
    delete root.dataset.waiting
  }
}
