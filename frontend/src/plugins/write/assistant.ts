import { ArrowUp, Bot, FileDiff, History, ListPlus, Pencil, Plug,
  Plus, RefreshCw, Reply as ReplyIcon, Square, Undo2, X } from 'lucide'
import { api, ask, button, div, el, get, icon, notify, pathOf, run, set,
  type Project, type Reference } from './ui'
import { writerOptions, type Writer } from './writer-options'
import { agentComposer, imageStrip, type ChatCommand, type ChatImage } from '../../shared/agent-composer'
import { chooseOption, commonCommands, commandResult, noteReadCommand, sessionAction, slash } from '../../shared/chat-commands'
import { createConversations } from './writer-conversations'
import { messageList, replyPreview, type Message, type ReplyTarget } from './writer-messages'
import type { BuildResult } from './preview/client'
import { TaskFailure, writerReply, type TaskChanges } from './writer-stream'
import { writerDiff } from './writer-diff'
import { spinner, writerFeedback } from './writer-feedback'
import { writerPrompts } from './writer-prompt'
import { canCreate, changeLive, detect, publishLive, publishWriter, setupWriter, showPlug,
  watchWriter, writerBot, type Live, type Status } from './writer-bot'
import './assistant.css'

type Hooks = {
  project: () => Project
  mode: () => 'draft' | 'refine'
  path: () => string
  flush: () => Promise<void>
  lock: (busy: boolean) => void
  applied: (files: string[], before: string, revision: string) => Promise<void>
  recovered?: () => Promise<void>
  showBuild?: (kind: 'pdf' | 'log', revision: string) => void
  engine: () => string | undefined
  history: (before?: string, after?: string) => void
  undoBlocked?: () => string
  undo: (before: string, after: string) => Promise<void>
  skills: () => Promise<string[]>
  showSkills: () => Promise<void>
  compile: () => Promise<unknown>
}
type Reply = Omit<TaskChanges, 'before'> & {done:true; text:string; live?:Live; before?:string; userMessage?:Message; assistantMessage?:Message}
type Draft = {instruction: string; reference?: Reference; reply?: ReplyTarget; images?: ChatImage[]}
type Turn = {
  turnId: string
  phase: 'preparing' | 'waiting' | 'finishing'
  stopping?: boolean
  blocked?: boolean
  reconnecting?: boolean
  user?: HTMLElement
  feedback?: ReturnType<typeof writerFeedback>
  steering?: {item: Draft; done: Promise<void>}
}

export function createAssistant(root: HTMLElement, hooks: Hooks) {
  const id = hooks.project().id
  const projectPath = pathOf(id)
  const abort = new AbortController()
  const { signal } = abort
  let ref: Reference | undefined
  let reply: ReplyTarget | undefined
  let target: Writer | undefined
  let status: Status | undefined
  let checkingBots = false, connecting = false, switching = false
  let generation = 0, order = 0
  root.classList.add('ww-assistant')
  root.setAttribute('aria-label','写作助手')
  const options = writerOptions(id, update)
  type Task = Draft & {
    order: number
    mode: ReturnType<Hooks['mode']>
    path: string
    botId: string
    conversationId?: string
    fix?: BuildResult
    selection: ReturnType<typeof options.selection>
  }
  // A conversation keeps its own transcript and composer state while another
  // conversation is visible. Only the project scheduler can start a write.
  function makeThread(conversationId?: string) {
    const log = div('wa-log')
    log.setAttribute('role','log')
    log.setAttribute('aria-label','项目写作对话')
    const intro = div('wa-intro')
    const transcript = div('wa-transcript',intro,log)
    const messagesUI = messageList(transcript, log, {
      main: () => hooks.project().main,
      showBuild: hooks.showBuild,
      supported: () => !!status?.conversations && !!status.messageActions,
      reply: selectReply, fork,
    })
    const progress = el('span', 'wa-state')
    progress.setAttribute('role','status')
    return {
      id: conversationId, log, intro, transcript, messagesUI, progress,
      historyReady: false, paused: false, scrollTop: 0,
      previous: undefined as {before: string; after: string} | undefined,
      draft: { instruction: '' } as Draft, drafts: [] as Draft[], queue: [] as Task[],
      editing: undefined as {item: Task; row: HTMLElement} | undefined,
    }
  }
  type Thread = ReturnType<typeof makeThread>
  type Running = Turn & {thread: Thread; instruction: string; rich: boolean}
  const threads = new Map<string | undefined, Thread>()
  let view = makeThread()
  let turn: Running | undefined
  view.progress.textContent = '检测中…'
  const caption = el('strong', 'wa-title', '小编')
  const create = button('创建小编', Plus, setup, true, 'wa-create')
  const refresh = button('重新检测小编', RefreshCw, reload)
  const live = button('连接实时写作', Plug, connect, false, 'wa-live')
  const history = button('修改历史', History, () => hooks.history(), false, 'wa-history')
  async function undoTask() {
    const { previous } = view
    if (turn || !previous || previous.after !== hooks.project().revision) throw Error('项目已有其他改动，请在历史版本中查看。')
    const task = previous
    if (!await ask('撤销本次任务', null, '将恢复到小编执行本次任务之前的文件内容。对话记录和历史版本都会保留。', '确认撤销')) return
    if (task !== view.previous || turn || signal.aborted || task.after !== hooks.project().revision) return
    await hooks.undo(task.before, task.after)
    if (view.previous === task) view.previous = undefined
    update()
  }
  const undo = button('撤销', Undo2, undoTask, true, 'wa-undo')
  const retract = button('撤回', Undo2, undoTask, true, 'wa-retract')
  retract.setAttribute('aria-label', '撤回本次任务')
  const review = button('查看本次更改', FileDiff, () => {
    const { previous } = view
    if (previous) hooks.history(previous.before, previous.after)
  }, false, 'wa-review')
  const conversations = createConversations(id,signal,() => showMessages(++generation), value => {
    switching = value
    update()
    if (!value && view.historyReady) input.focus({preventScroll:true})
  }, conversationId => {
    const thread = threads.get(conversationId)
    if (!thread) return ''
    if (turn?.thread === thread) return turn.blocked ? thread.progress.textContent || '待处理' : '执行中'
    if (thread.queue.length) return (thread.paused ? '已暂停' : '排队中') + ' · ' + thread.queue.length
    return hasDraft(thread) ? '草稿' : ''
  })
  const head = div('wa-head', icon(Bot,22), caption, create, refresh, live, conversations.root, view.progress, review, undo, retract, history)
  const replying = div('wa-reply-draft')
  const excerpt = el('span')
  const quoted = div('wa-quote', excerpt, button('取消引用',X, () => quote()))
  const input = el('textarea')
  input.setAttribute('aria-label','输入写作要求')
  input.rows = 1
  input.maxLength = 12000
  const runningText = el('span', 'wa-preview')
  const current = div('wa-current', spinner(), runningText)
  current.setAttribute('role','status')
  current.setAttribute('aria-label','正在执行的写作要求')
  const background = button('返回运行中的对话', undefined, () => {
    if (turn?.thread.id && turn.thread !== view) return conversations.select(turn.thread.id)
  }, false, 'wa-background')
  const pending = div('wa-pending')
  pending.setAttribute('aria-label', '写作队列')
  pending.setAttribute('role', 'region')
  const send = button('发送写作要求', ArrowUp, submit, false, 'wa-send')
  const cancel = button('停止生成', Square, stop, false, 'wa-stop')
  const composer = agentComposer(input, {
    signal, change: updateSend, error: notify,
    localCommands: () => [
      ...commonCommands, noteReadCommand, { name: 'skills', description: '选择项目技能' },
      { name: 'compile', description: '编译当前论文' },
    ],
    async commands() {
      if (!target || !view.historyReady) return []
      const [skills, native] = await Promise.all([
        hooks.skills().catch(() => []),
        api<{commands: ChatCommand[]}>(projectPath + '/assistant/commands',
          sessionParams(), 'POST', signal).catch(() => ({commands: []})),
      ])
      return [...skills.map(name => ({name, description: '当前论文的已启用技能'})), ...(native.commands ?? [])]
    },
  })
  const compose = div('wa-compose', replying, quoted, composer.tray, input, options.root, div('wa-actions', composer.tools, cancel, send))
  head.dataset.guide = 'write-bot'
  create.dataset.guide = 'write-create-bot'
  live.dataset.guide = 'write-live'
  quoted.dataset.guide = 'write-quoted'
  review.dataset.guide = 'write-review'
  options.root.dataset.guide = 'write-options'
  compose.dataset.guide = 'write-compose'
  const notice = div('wa-notice', el('span', '',
    '小编可以直接编辑和编译论文。项目可能出现在 Orca 列表中。需要审批或回答时，请在输入框上方处理。'),
    button('关闭小编使用提示', X, dismissNotice))
  function dismissNotice() {
    set('writer-workspace-notice', true)
    notice.hidden = true
  }
  const prompts = writerPrompts(projectPath, signal)
  root.replaceChildren(head, view.transcript, notice, current, background, prompts.root, pending, compose)

  function updateSend() {
    const blocked = checkingBots || connecting || switching || composer.busy()
    send.disabled = !target || !options.ready() || blocked || !view.historyReady || (!input.value.trim() && !composer.images().length)
    conversations.disable(blocked)
    view.messagesUI.lock(blocked || !view.historyReady, blocked || !!turn || hasDraft() || !view.historyReady)
  }

  function hasDraft(thread = view) {
    const {instruction, reference, reply, images} = thread === view ? draft() : thread.draft
    return !!(thread.queue.length || thread.drafts.length || reference || reply || images?.length || instruction.trim() ||
      (thread === view && composer.busy()))
  }

  function hasAnyDraft() { return hasDraft() || [...threads.values()].some(hasDraft) }

  function update() {
    const { editing, progress, queue } = view
    const visible = turn?.thread === view ? turn : undefined
    const disabled = !!turn || !!editing || checkingBots || connecting || switching
    input.disabled = switching
    composer.lock(switching)
    options.lock(disabled)
    refresh.disabled = disabled
    create.disabled = disabled
    create.hidden = !status || !canCreate(status)
    const title = status?.creationPending ? '撤销临时配对' : '创建小编'
    if (create.title !== title) {
      create.title = title
      create.setAttribute('aria-label', title)
      create.replaceChildren(title)
    }
    const active = !!(status?.connected || status?.pendingDisconnect)
    const canEnable = turn?.phase === 'waiting' && !turn.stopping && !active
    live.disabled = connecting || checkingBots || switching || (!target && !active) ||
      (!canEnable && (!!turn || !!editing))
    showPlug(live, status)
    if (canEnable) live.title = '连接实时反馈，下一轮生效'
    progress.classList.toggle('running', !!visible && visible.phase !== 'finishing')
    current.hidden = !visible
    if (runningText.textContent !== (visible?.instruction || ''))
      runningText.title = runningText.textContent = visible?.instruction || ''
    background.hidden = !turn || !!visible
    background.disabled = switching || connecting
    const label = turn?.blocked ? '其他对话' + turn.thread.progress.textContent + ' · 去处理' : '另一个对话正在执行 · 查看'
    background.textContent = background.title = label
    background.setAttribute('aria-label', label)
    // Keep partially filled approval forms with their active task.
    if (turn && !visible) prompts.root.remove()
    else if (!prompts.root.parentNode) pending.before(prompts.root)
    prompts.suspend(!turn || turn.phase !== 'waiting' || !!turn.stopping || !!turn.reconnecting || !!turn.steering)
    turn?.feedback?.connection(!!status?.connected, !!status?.pendingDisconnect, live.disabled)
    notice.hidden = !target || !status?.nativeWorkspace || get('writer-workspace-notice', false)
    refreshActions()
    quoted.hidden = !ref
    cancel.hidden = !visible || visible.phase === 'finishing'
    cancel.disabled = !!turn?.stopping
    const enqueue = !!turn || !!queue.length
    input.placeholder = !enqueue ? '输入写作要求，或选中文字后点击「引用」…'
      : status?.turnControl && visible?.phase === 'waiting' && !visible.stopping && !visible.blocked ? '按 Enter 排队，点 Steer 补充当前任务…'
      : '按 Enter 加入队列…'
    send.title = enqueue ? '加入队列' : '发送写作要求'
    send.setAttribute('aria-label', send.title)
    send.replaceChildren(icon(enqueue ? ListPlus : ArrowUp,17))
    updateSend()
    drawQueue()
  }

  function refreshActions() {
    const { previous } = view
    const reason = turn ? '请等待本项目的小编任务结束'
      : checkingBots || switching ? '请等待对话加载完成'
      : !previous ? '当前对话暂无可撤回的文件改动'
      : previous.after !== hooks.project().revision ? '项目已有后续修改，请在版本历史中查看'
      : ''
    undo.hidden = !!reason
    const blocked = reason || hooks.undoBlocked?.()
    retract.disabled = !!blocked
    retract.title = blocked || '撤回小编本次任务的文件改动'
    review.hidden = !previous || !!turn
  }
  function quote(next?: Reference) {
    if (switching) return notify('正在切换对话，请稍后再引用。')
    if (next && next.text.length > 30000) {
      notify('引用超过 30000 字符，请缩短后再试。')
      return
    }
    ref = next && { ...next }
    excerpt.title = excerpt.textContent = ref?.text || ''
    update()
    input.focus({preventScroll:true})
  }
  function prompt(instruction: string) {
    input.value = input.value.trim() ? input.value + '\n' + instruction : instruction
    update()
    input.focus({preventScroll:true})
    input.setSelectionRange(input.value.length, input.value.length)
  }
  function setReply(next?: ReplyTarget) {
    reply = next
    replying.replaceChildren()
    if (reply) replying.append(replyPreview(reply, () => selectReply()))
  }
  function selectReply(next?: ReplyTarget) {
    if (switching || (next && !view.historyReady)) return
    setReply(next)
    updateSend()
    input.focus({preventScroll:true})
    if (next) compose.scrollIntoView({block:'nearest'})
  }
  async function fork(message: ReplyTarget) {
    const seq = generation
    const action = message.role === 'user' ? 'rewind' : 'branch'
    if (action === 'rewind' && !await ask('回溯到此处', null,
      '将从这条消息之前开启新对话，并把原文放回输入框。原对话会保留，项目文件不会回滚。', '确认回溯')) return
    if (signal.aborted || seq !== generation || turn || hasDraft()) return
    if (await conversations.fork(action, message.id)) {
      if (action === 'rewind') prompt(message.text)
      compose.scrollIntoView({block:'nearest'})
    }
  }
  function entry(owner: Thread, role: Message['role'], text: string, meta?: Message, replyTo?: ReplyTarget) {
    owner.intro.hidden = true
    return owner.messagesUI.entry(role, text, meta, replyTo)
  }
  function changed(owner: Thread, node: HTMLElement, diff: Pick<Message, 'files'|'before'|'revision'|'changes'|'counts'>) {
    const {before, revision} = diff
    if (!diff.files.length && !diff.changes?.length) return
    if (before && revision) owner.previous = {before, after:revision}
    node.closest('.wa-message')!.append(writerDiff(id, diff, () => hooks.history(before, revision), signal))
  }
  function bottom(owner: Thread) {
    owner.scrollTop = Infinity
    if (owner === view) owner.transcript.scrollTop = owner.transcript.scrollHeight
  }

  function selectThread(id?: string) {
    if (threads.get(id) === view) return
    view.draft = draft()
    if (view.transcript.clientHeight) view.scrollTop = view.transcript.scrollTop
    // Re-read idle histories on return, without accumulating detached DOM.
    if (threads.get(view.id) === view && turn?.thread !== view && !hasDraft() && !view.paused)
      threads.delete(view.id)
    const next = threads.get(id) ?? makeThread(id)
    if (!threads.size && !view.id && !view.historyReady) next.draft = view.draft
    threads.set(id, next)
    view.transcript.replaceWith(next.transcript)
    view.progress.replaceWith(next.progress)
    view = next
    restore(view.draft)
    update()
    view.transcript.scrollTop = Math.min(view.scrollTop, view.transcript.scrollHeight)
  }

  async function openBot() {
    const seq = ++generation
    view.historyReady = false
    target = writerBot(status)
    options.load(target, status?.agents ?? [])
    if (!target) {
      await conversations.load('', false)
      const {intro, progress, messagesUI} = view
      messagesUI.clear()
      intro.hidden = false
      intro.replaceChildren(el('strong','','小编尚未就绪'), el('p','',status?.hint || '请先在本机 Orca 创建唯一的「小编」。'))
      progress.title = status?.hint || ''
      progress.textContent = status?.reason === 'ambiguous' ? '小编重名' : '未就绪'
      update()
      return
    }
    if (!options.ready()) notify('之前的写作配置已不可用，请重新选择 Harness、模型和思考强度。')
    await conversations.load(target.id, !!status?.conversations, hasAnyDraft)
    if (signal.aborted || generation !== seq) return
    // The composer stays usable during detection. Re-check after the list
    // request so text typed during the round trip stays on the original chat.
    if (!hasAnyDraft()) threads.clear()
    await showMessages(seq, true)
  }

  async function showMessages(seq: number, reload = false) {
    if (!target) return
    const selected = conversations.selected()
    if (status?.conversations && !selected) throw Error('请选择本项目的对话。')
    selectThread(selected)
    const owner = view
    const { messagesUI, progress, intro } = owner
    if (turn?.thread === owner || (owner.historyReady && !reload)) return
    owner.historyReady = false
    progress.textContent = progress.title = ''
    messagesUI.clear()
    intro.hidden = false
    intro.replaceChildren(el('p','','正在读取项目对话…'))
    const query = new URLSearchParams({botId:target.id})
    if (selected) query.set('conversationId',selected)
    const messages = await api<Message[]>(projectPath + '/messages?' + query,undefined,'GET',signal).catch(error=>{
      if (generation === seq) intro.replaceChildren(el('p','','读取失败，请重新检测小编。'))
      throw error
    })
    if (signal.aborted || generation !== seq) return
    intro.replaceChildren(el('strong','',target.name),el('p','','可以从一段原文、一张图或一份论文提纲开始。'))
    owner.previous = undefined
    for (const item of messages) changed(owner, entry(owner,item.role,item.text,item),item)
    owner.historyReady = true
    bottom(owner)
    update()
    if (status?.previousReply && selected) run(() => offerRecovery(owner, query))
  }
  async function offerRecovery(owner: Thread, query: URLSearchParams) {
    const {intro, log} = owner
    const path = projectPath + '/assistant/'
    const result = await api<{available:boolean}>(path+'previous?'+query,undefined,'GET',signal)
    if (!result.available || signal.aborted || threads.get(owner.id) !== owner || turn?.thread === owner || log.querySelector('.wa-earlier')) return
    const recover = button('找回答复',undefined,async () => {
      if (turn || view !== owner || switching || checkingBots || connecting) return
      const seq = generation
      switching = recover.disabled = true
      update()
      try {
        await api(path+'recover-previous',Object.fromEntries(query),'POST',signal)
        if (signal.aborted || seq !== generation) return
        await showMessages(++generation, true)
        await hooks.recovered?.()
      } finally {
        switching = recover.disabled = false
        update()
      }
    })
    intro.hidden = true
    log.append(div('wa-earlier', el('span','','上次答复未同步，可从 Orca 找回。'), recover))
    bottom(owner)
  }
  async function reload(info?: Status) {
    if (turn || checkingBots || switching) return
    checkingBots = true
    update()
    try {
      status = info ?? await detect()
      if (signal.aborted) return
      if (!info) publishLive(status)
      await openBot()
    } finally {
      checkingBots = false
      update()
      run(drain)
    }
  }

  async function setup() {
    if (turn || !status) return
    await setupWriter(root, signal, status.purpose)
    if (!signal.aborted) publishWriter(await detect())
  }

  async function connect() {
    if (live.disabled || connecting || !status) return
    const original = turn, connected = status.connected
    connecting = true
    update()
    try {
      const message = await changeLive(status, () => signal.aborted || (!!turn && turn !== original) || status?.connected !== connected)
      if (message && !signal.aborted) notify(message)
    } finally {
      connecting = false
      update()
      run(drain)
    }
  }
  watchWriter(signal, state => {
    if (status) { Object.assign(status, state); update() }
  }, info => {
    if (turn || switching || checkingBots || signal.aborted) return
    const next = writerBot(info)
    if (!next || next.id !== target?.id || !view.historyReady) {
      run(() => reload(info))
      return
    }
    // Refresh defaults without changing the current conversation, its history or the draft.
    status = info
    target = next
    options.load(target, info.agents ?? [])
    update()
  })

  function draft(): Draft {
    return {instruction: input.value, reference: ref, reply, images: composer.images()}
  }
  function restore(item: Draft) {
    input.value = item.instruction
    composer.setImages(item.images)
    setReply(item.reply)
    ref = item.reference
    excerpt.title = excerpt.textContent = ref?.text || ''
  }

  function queueChanged() {
    update()
    return drain()
  }

  function removeButton(item: Task) {
    const owner = view
    const {queue} = owner
    const remove = button('移出队列', X, () => {
      const index = queue.indexOf(item)
      if (index < 0 || item === turn?.steering?.item) return
      if (item === owner.editing?.item) owner.editing = undefined
      queue.splice(index, 1)
      return queueChanged()
    })
    remove.title = '取消发送，移出队列'
    return remove
  }

  function edit(item: Task) {
    const owner = view
    if (owner.editing || item === turn?.steering?.item || !owner.queue.includes(item)) return
    const field = el('textarea', 'wa-edit-field')
    field.setAttribute('aria-label', '编辑排队要求')
    field.maxLength = input.maxLength
    field.rows = 1
    field.value = item.instruction
    function finish(save: boolean) {
      if (owner.editing?.item !== item) return
      if (save) {
        if (!field.value.trim()) return
        item.instruction = field.value.trim()
      }
      owner.editing = undefined
      input.focus({preventScroll:true})
      return queueChanged()
    }
    const save = button('保存修改', undefined, () => finish(true))
    const discard = button('取消编辑', undefined, () => finish(false))
    field.oninput = () => { save.disabled = !field.value.trim() }
    field.onkeydown = e => {
      if (e.isComposing || e.keyCode === 229 || e.shiftKey || !['Escape','Enter'].includes(e.key)) return
      e.preventDefault()
      e.stopPropagation()
      run(() => finish(e.key === 'Enter'))
    }
    const row = div('wa-queue-item wa-editing', field, discard, save, removeButton(item))
    owner.editing = {item, row}
    update()
    field.focus({preventScroll:true})
    field.setSelectionRange(field.value.length, field.value.length)
    row.scrollIntoView({block:'nearest'})
  }

  function drawQueue() {
    const owner = view
    const {queue, drafts, editing, paused, historyReady} = owner
    const active = turn?.thread === owner ? turn : undefined
    pending.hidden = !queue.length && !drafts.length
    // Keep the live editor mounted across turn transitions, including IME input.
    for (const child of [...pending.children]) if (child !== editing?.row) child.remove()
    let anchor = pending.firstChild
    function preview(item: Draft) {
      const text = el('span', 'wa-preview', item.instruction || item.reference?.text || item.reply?.text)
      if (item.images?.length) text.prepend('[' + item.images.length + ' 张图片] ')
      if (item.reply) text.prepend(icon(ReplyIcon, 13), ' ')
      text.title = [item.instruction, item.reference?.text, item.reply?.text].filter(Boolean).join('\n\n')
      return text
    }
    for (const item of drafts) {
      const recover = button('恢复草稿', undefined, () => {
        drafts.splice(drafts.indexOf(item), 1)
        if (input.value || ref || reply || composer.images().length) drafts.push(draft())
        restore(item)
        update()
        input.focus({preventScroll:true})
      })
      recover.title = '恢复到输入框，保留当前草稿'
      pending.insertBefore(div('wa-recovery', preview(item), recover, button('丢弃草稿', X, () => {
        drafts.splice(drafts.indexOf(item), 1)
        update()
      })), anchor)
    }
    if (!queue.length) return
    const label = paused ? '队列已暂停' : editing?.item === queue[0] ? '等待编辑完成' : '排队中'
    const header = div('wa-queue-header', el('span', '', label + ' · ' + queue.length))
    if (paused && !active) {
      const resume = button('继续队列', undefined, () => {
        owner.paused = false
        return queueChanged()
      })
      resume.disabled = !target || checkingBots || connecting || !historyReady || switching || queue[0] === editing?.item
      header.append(resume)
    }
    pending.insertBefore(header, anchor)
    queue.forEach((item, index) => {
      if (item === editing?.item) {
        if (!anchor) pending.append(editing.row)
        anchor = null
        return
      }
      const steer = button('Steer', undefined, () => supplement(item))
      steer.hidden = !active
      steer.disabled = !status?.turnControl || active?.phase !== 'waiting' || !!active.stopping || !!active.steering || !!active.blocked || !!item.reference || !!item.reply || !!item.images?.length || !!slash(item.instruction) || !!active.rich
      steer.title = !status?.turnControl ? '重启 YY 加载新版 Write 后即可使用 Steer'
        : active?.rich || item.images?.length || slash(item.instruction) ? '图片和命令按队列单独发送'
        : item.reference || item.reply ? '含引用的要求需单独发送' : '立即补充到当前任务'
      const modify = button('编辑要求', Pencil, () => edit(item))
      modify.disabled = !!editing
      const remove = removeButton(item)
      if (turn?.steering?.item === item) {
        remove.disabled = modify.disabled = true
        steer.textContent = '补充中…'
      }
      pending.insertBefore(div('wa-queue-item', el('span', '', String(index + 1)), preview(item), steer, modify, remove), anchor)
    })
  }

  async function stop() {
    const active = turn
    if (!active || active.thread !== view || active.stopping || active.phase === 'finishing') return
    const {progress} = active.thread
    active.thread.paused = active.stopping = true
    update()
    progress.textContent = '正在停止…'
    if (active.phase !== 'waiting') return
    try {
      const body = status?.turnControl ? {turnId: active.turnId} : {}
      const result = await api<{stopped:boolean}>(projectPath + '/assistant/stop', body, 'POST', signal)
      if (!result.stopped) throw Error('任务尚未确认停止，请稍后核对。')
    } catch (e) {
      if (active !== turn || signal.aborted) return
      active.stopping = false
      progress.textContent = '写作中…'
      update()
      throw e
    }
  }

  function supplement(item: Task) {
    const active = turn
    const {queue, editing} = view
    if (active?.phase !== 'waiting' || active.thread !== view || active.stopping || active.steering || active.blocked ||
        item === editing?.item || item.reference || item.reply || item.images?.length || active.rich ||
        slash(item.instruction) || !queue.includes(item)) return
    const body = {turnId: active.turnId, instruction: item.instruction}
    const done = api<{accepted:boolean}>(projectPath + '/assistant/steer', body, 'POST', signal)
      .then(result => {
        if (result.accepted !== true) throw Error('未确认小编收到补充要求，请检查 Orca 会话。')
        queue.splice(queue.indexOf(item), 1)
        active.user?.append('\n\n补充要求：' + item.instruction)
      })
      .catch(error => {
        active.thread.paused = true
        if (!signal.aborted) notify(error)
      })
      .finally(() => {
        active.steering = undefined
        update()
      })
    active.steering = {item, done}
    update()
  }

  function fix(data: BuildResult) {
    if (!target || !options.ready() || switching || !view.historyReady || checkingBots || connecting)
      return notify('请先连接小编，确认当前项目的写作对话。')
    if (turn || hasDraft()) return notify('请先完成当前任务，发送或清空草稿和队列。')
    if (!status?.nativeWorkspace && !status?.buildFeedback) {
      prompt('请检查并修复以下 LaTeX 编译问题，保留论文内容。\n' + data.log.slice(-4200))
      return
    }
    run(() => submit(data))
  }

  function sessionParams() {
    return { botId: target?.id, conversationId: view.id, agent: options.selection().agent }
  }
  function command(instruction: string) {
    const parsed = slash(instruction)
    if (!parsed) return false
    const { name, argument } = parsed
    if (!commonCommands.some(c => c.name === name) && !['compile', 'skills'].includes(name) && !sessionAction(name)) return false
    if (composer.images().length || ref || reply) throw Error('请单独使用界面命令，先移除图片、引用或回复。')
    if (!['compact', 'model', 'harness', 'effort'].includes(name) && argument) throw Error('请单独输入 /' + name + '。')
    if (!['new', 'clear'].includes(name) && (turn || view.queue.length)) throw Error('请等待写作任务结束再使用此命令。')
    const clear = () => { input.value = ''; updateSend() }
    if (chooseOption(options.root, name, argument)) { clear(); return true }
    if (name === 'new' || name === 'clear') {
      if (!status?.conversations) throw Error('当前服务不支持新对话。')
      clear()
      run(async () => { await conversations.fresh() })
    } else if (name === 'skills') {
      clear()
      run(hooks.showSkills)
    } else if (name === 'compile') {
      clear()
      run(async () => { await hooks.compile() })
    } else {
      switching = true
      update()
      report(view, '执行命令中…')
      run(async () => {
        try {
          const result = await api<{ok: boolean}>(projectPath + '/assistant/commands',
            {...sessionParams(), command: name, instructions: argument || undefined}, 'POST', signal)
          if (!result.ok) throw Error('命令状态未确认，请核对会话。')
          clear()
          notify(commandResult(name))
        } finally {
          switching = false
          report(view, '')
          update()
        }
      })
    }
    return true
  }
  function submit(fix?: BuildResult) {
    const images = composer.images()
    const instruction = fix ? '请编译当前项目，检查日志并修复错误，保留论文内容。重新编译验证并说明结果。'
      : input.value.trim() || (images.length ? '请分析这些图片。' : '')
    if (!target || !options.ready() || connecting || checkingBots || switching ||
        !view.historyReady || !instruction || signal.aborted || composer.busy()) return
    if (!fix && command(instruction)) return
    if (!view.queue.length && turn?.thread !== view) view.paused = false
    view.queue.push({order: ++order, instruction, reference: ref, reply, mode: hooks.mode(), botId: target.id, fix,
      conversationId: view.id, ...(images.length && {images}),
      path: hooks.path() || hooks.project().main, selection: options.selection()})
    restore({instruction:''})
    input.focus({preventScroll:true})
    return queueChanged()
  }

  // Dispatch in submission order across the project. A paused or actively
  // edited head blocks its own conversation only. Navigation never takes the lock.
  function nextThread() {
    let next: Thread | undefined
    for (const thread of threads.values()) {
      const first = thread.queue[0]
      if (!first || thread.paused || first === thread.editing?.item || !thread.historyReady) continue
      if (!next || first.order < next.queue[0].order) next = thread
    }
    return next
  }

  function pauseProject() {
    for (const thread of threads.values()) if (thread.queue.length) thread.paused = true
  }

  async function drain() {
    if (turn || signal.aborted || checkingBots || connecting) return
    let owner = nextThread()
    if (!owner) return
    let locked = false
    try {
      hooks.lock(true)
      locked = true
      while (owner && !signal.aborted && !connecting) {
        const task = owner.queue[0]
        if (task.botId !== target?.id || task.conversationId !== owner.id)
          throw Error('小编或对话已变更，请核对原来的对话后继续。')
        if (task.reply && !status?.messageActions) throw Error('当前服务暂不支持回复，请恢复原服务后继续。')
        turn = {thread: owner, instruction: task.instruction, turnId: crypto.randomUUID(), phase: 'preparing',
          rich: !!task.images?.length || !!slash(task.instruction)}
        owner.queue.shift()
        await cycle(task, turn)
        turn = undefined
        if (owner.paused && status?.previousReply && owner.id && !signal.aborted) {
          const query = new URLSearchParams({botId: task.botId, conversationId:owner.id})
          const stopped = owner
          run(() => offerRecovery(stopped, query))
        }
        owner = nextThread()
      }
    } catch (error) {
      pauseProject()
      throw error
    } finally {
      turn = undefined
      if (locked) hooks.lock(false)
      update()
    }
  }

  function report(owner: Thread, state: string, reason?: string) {
    owner.progress.textContent = state
    owner.progress.title = reason || state
    if (reason && owner === view) notify(reason)
  }

  // One request owns the entire native task, including all tool calls and builds.
  async function cycle({fix, order: _order, ...task}: Task, active: Running) {
    const owner = active.thread
    try {
      const reply = await write(task, active, fix)
      if (!reply || signal.aborted) return
      const {result, before} = reply
      report(owner, '同步项目…')
      await hooks.applied(result.files, before, result.revision)
      if (signal.aborted) return
      if (result.files.length) report(owner, '已修改 ' + result.files.length + ' 个文件')
      else if (task.mode === 'refine') report(owner, '未修改','本次未修改文件，可切换到初稿模式查看回复。')
      else report(owner, '')
    } catch (error) {
      owner.paused = true
      pauseProject()
      if (!signal.aborted) {
        report(owner, '需检查')
        notify(error)
      }
    } finally {
      await settleSteer(active)
      if (active.stopping && !signal.aborted) report(owner, '已停止')
    }
  }

  // A late Steer acknowledgement must not block showing an already committed
  // edit. It does block the next queue item, even on failure.
  async function settleSteer(active:Turn) {
    if (!active.steering) return
    active.phase = 'finishing'
    update()
    await active.steering.done
  }

  async function write(task: Omit<Task,'fix'|'order'>, active: Running, feedback?:BuildResult) {
    const owner = active.thread
    const {log, transcript, messagesUI, progress, drafts} = owner
    let answer: HTMLElement | undefined
    let completed = false
    let submittedRevision: string | undefined
    report(owner, '准备中…')
    update()
    try {
      await hooks.flush()
      const skills = active.stopping ? [] : await hooks.skills()
      if (signal.aborted) return
      if (active.stopping) {
        drafts.push(task)
        return
      }
      // Capture the latest revision only after the previous edit has been applied.
      const before = hooks.project().revision
      submittedRevision = before
      const repairId = feedback?.revision === before ? feedback.repairId : undefined
      // Older running Write services reject unknown fields. Keep queue
      // operations local until the server advertises per-turn controls.
      const {reply: replyingTo, ...payload} = task
      const body = {...payload, replyTo: replyingTo?.id, revision:before, repairId,
        engine: status?.nativeWorkspace ? hooks.engine() : undefined,
        turnId:status?.turnControl ? active.turnId : undefined, skills}
      log.querySelector('.wa-earlier')?.remove()
      active.user = entry(owner, 'user',task.instruction,undefined,replyingTo)
      if (task.images?.length) active.user.before(imageStrip(task.images))
      answer = entry(owner, 'assistant','')
      const stream = active.feedback = writerFeedback(answer, task.mode === 'draft' && !!status?.connected, connect, task.mode === 'draft')
      bottom(owner)
      if (!notice.hidden) dismissNotice()
      report(owner, feedback ? '修复中…' : '写作中…')
      active.phase = 'waiting'
      update()
      const follows = () => transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 36
      const result = await writerReply<Reply>({
        url:projectPath+'/assistant',body,signal,
        canRecover:()=>!!status?.turnRecovery && !!body.turnId && !active.stopping,
        reconnecting:()=>{
          if (active.stopping) return
          active.reconnecting = true
          prompts.suspend(true)
          report(owner, '正在找回回复…')
          stream.state('正在连接原任务，不会重复发送…')
        },
        blockedOn:(reason, card) => {
          if (active.stopping || turn !== active || signal.aborted) return
          active.reconnecting = false
          active.blocked = !!reason
          prompts.show(active.turnId,reason,card)
          report(owner, reason === 'permission' ? '等待审批' : reason ? '等待回答' : '写作中…')
          update()
          stream.state(reason === 'permission' ? '等待审批' : reason ? '等待回答' : '')
        },
        preview:(delta,snapshot) => {
          const follow = follows()
          stream.preview(delta,snapshot)
          if (follow) bottom(owner)
        },
        tool:event => {
          const follow = follows()
          stream.tool(event)
          if (follow) bottom(owner)
        },
      })
      completed = true
      active.phase = 'finishing'
      if (signal.aborted) return
      const follow = follows()
      stream.finish()
      active.feedback = undefined
      update()
      if (result.live) publishLive(result.live)
      answer.textContent = result.text
      messagesUI.tools(active.user, 'user', result.userMessage)
      messagesUI.tools(answer, 'assistant', result.assistantMessage, result.revision)
      conversations.sent(task.instruction, owner.id)
      const start = result.before || result.assistantMessage?.before || before
      changed(owner, answer, {...result,before:start,changes:result.changes ?? result.assistantMessage?.changes})
      if (!transcript.clientHeight) owner.scrollTop = Infinity
      else if (follow) {
        const top = answer.getBoundingClientRect().top - transcript.getBoundingClientRect().top
        transcript.scrollTop += top - 44
      }
      answer = undefined
      return {result,before:start}
    } catch (error) {
      if (signal.aborted) return
      owner.paused = true
      // Allow other conversations to continue only on a confirmed unchanged
      // revision. A lost response or incomplete sync can still own the files.
      const outcome = error instanceof TaskFailure ? error.outcome : undefined
      const changes = outcome?.files.length ? outcome : undefined
      if (!outcome || changes || outcome.before !== submittedRevision || outcome.revision !== submittedRevision)
        pauseProject()
      // A sent request stays in the transcript. Never overwrite the next
      // draft, even when it is empty. Unsent or stopped work is opt-in only.
      if (!completed && !changes && (!active.user || active.stopping)) drafts.push(task)
      progress.textContent = active.stopping ? '已停止' : '需检查'
      const hint = error instanceof Error ? error.message : '任务中断，请检查 Orca 聊天。'
      if (answer) {
        active.feedback?.finish()
        active.feedback = undefined
        answer.textContent = hint
        if (changes) {
          messagesUI.tools(answer,'assistant')
          changed(owner, answer, changes)
        }
      }
      notify(hint)
    } finally {
      prompts.clear()
    }
  }

  input.oninput = updateSend
  input.onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing && !e.shiftKey && e.keyCode !== 229) {
      e.preventDefault()
      run(submit)
    }
  }
  update()
  run(() => reload())
  return {
    quote, prompt, fix, refreshActions, busy: () => !!turn || switching, queued: () => [...threads.values()].reduce((n, thread) => n + thread.queue.length, 0),
    hasDraft: hasAnyDraft,
    reconnect: () => run(reload),
    destroy: () => abort.abort(),
  }
}
