import { Check, Copy, Monitor, RefreshCw, X, createElement, type IconNode } from 'lucide'
import { agentName, type BotStatus } from './orca'
import './bot-creation.css'

type Choice = { id: string; label: string }
type Agent = { id: string; models: (Choice & { efforts: Choice[] })[]; permissions: string[] }
type Options = { defaultAgent: string; agents: Agent[]; pendingDisconnect: boolean }
type Outcome = { state: 'created' | 'existing' | 'unknown' | 'unavailable' | 'rejected'; pendingDisconnect: boolean }
const permissions: Record<string, string> = {
  ask: '请求批准', auto: '替我批准', 'accept-edits': '接受编辑', 'full-access': '完全访问',
}
const custom = '__custom_model__'

interface BotCreation {
  name: string
  workspace: string
  description: string
  icon: IconNode
  identity: string
  // Some roles only accept an explicit model with a fixed effort and permission.
  fixed?: { effort: Choice; permission: string; unavailable: string; preferredModel?: string }
  manualLabel?: string
  manualTitle?: string
  check(signal: AbortSignal): Promise<BotStatus>
  request<T>(path: '/options' | '/create' | '/create/disconnect', signal: AbortSignal, body?: object): Promise<T>
  manual?(purpose: string, signal: AbortSignal): Promise<boolean>
}

export function openCreationForm(root: HTMLElement, parent: AbortSignal, bot: BotCreation): Promise<boolean> {
  if (parent.aborted) return Promise.resolve(false)
  const { name, workspace, identity, fixed } = bot
  const life = new AbortController()
  const { signal } = life
  const dialog = document.createElement('dialog')
  dialog.className = 'rs-create'
  dialog.setAttribute('aria-label', '创建' + name)
  dialog.innerHTML = `
    <header><strong tabindex="-1" autofocus>新建 bot</strong><button></button></header>
    <div class="rs-body">
      <div class="rs-profile">
        <span class="rs-picture"></span>
        <div><input aria-label="Bot 名称" readonly><small></small></div>
        <span class="rs-computer">本地 Windows</span>
      </div>
      <div class="rs-label">
        <label for="rs-purpose">身份</label>
        <button class="rs-reset" hidden>恢复默认</button>
        <button class="rs-copy" title="复制身份" aria-label="复制身份"></button>
      </div>
      <textarea id="rs-purpose" aria-label="Bot 身份" rows="5" maxlength="1000" required></textarea>
      <div class="rs-choices">
        <label>智能体<select name="agent"></select></label>
        <label>模型<select name="model"></select></label>
        <label class="rs-custom" hidden>模型 ID<input type="text" maxlength="512" placeholder="填写 Orca 中的模型 ID"></label>
        <label>推理强度<select name="effort"></select></label>
        <label>权限<select name="permission"></select></label>
      </div>
      <p class="rs-warning" hidden>完全访问允许智能体无需逐项批准就执行操作。</p>
      <div class="rs-review" hidden>
        <strong></strong>
        <p></p>
      </div>
      <div class="rs-info" role="status"></div>
      <button class="rs-revoke" hidden>重试撤销临时配对</button>
    </div>
    <footer>
      <button class="rs-native"></button>
      <button class="rs-check" title="重新检测" aria-label="重新检测"></button>
      <button class="rs-cancel">取消</button>
      <button class="rs-primary">创建</button>
    </footer>`
  const get = <T extends HTMLElement = HTMLElement>(s: string) => dialog.querySelector<T>(s)!
  const button = (s: string) => get<HTMLButtonElement>(s)
  const pick = (s: string) => get<HTMLSelectElement>('select[name="' + s + '"]')
  const agent = pick('agent'), model = pick('model'), effort = pick('effort'), permission = pick('permission')
  const purpose = get<HTMLTextAreaElement>('textarea'), modelId = get<HTMLInputElement>('.rs-custom input')
  const info = get('.rs-info'), review = get('.rs-review')
  const back = button('header button'), cancel = button('.rs-cancel'), create = button('.rs-primary')
  const reset = button('.rs-reset'), copy = button('.rs-copy'), native = button('.rs-native')
  const refresh = button('.rs-check'), revoke = button('.rs-revoke')
  const icon = (node: IconNode) => createElement(node, { 'aria-hidden': 'true' })
  back.title = '返回 ' + workspace
  back.setAttribute('aria-label', back.title)
  back.append(icon(X))
  native.textContent = bot.manualLabel ?? ''
  native.title = bot.manualTitle ?? native.textContent
  if (fixed) {
    effort.add(new Option(fixed.effort.label, fixed.effort.id))
    permission.add(new Option(permissions[fixed.permission] ?? fixed.permission, fixed.permission))
    for (const field of [effort, permission]) {
      field.title = '由 ' + workspace + ' 固定，无法更改'
      field.classList.add('rs-fixed')
    }
  }
  get<HTMLInputElement>('.rs-profile input').value = name
  get('.rs-profile small').textContent = workspace + ' · ' + bot.description
  get('.rs-review strong').textContent = '允许 YY 临时连接本机 Orca 并创建' + name + '？'
  get('.rs-review p').textContent = '本次配对可在本机运行命令。YY 仅用它创建' + name +
    '，完成后立即尝试撤销。新配对可能替换未使用的链接。Orca 会启动首次对话，可能计费。'
  get('.rs-picture').append(icon(bot.icon))
  get('.rs-computer').prepend(icon(Monitor))
  refresh.append(icon(RefreshCw))
  copy.append(icon(Copy))
  purpose.value = identity
  const host = root.closest('.yy-shell') ?? root.closest('dialog') ?? document.body
  let catalog: Options | undefined
  let busy = false, reviewing = false, pending = false, nativeOpen = false
  let submitted = false, found = false, checking = false, unavailable = false
  let copyTimer = 0, timer = 0, deadline = Date.now() + 180000
  const selected = () => catalog?.agents.find(a => a.id === agent.value)
  const currentModel = () => selected()?.models.find(m => m.id === model.value)
  const isCustom = () => !fixed && model.value === custom
  const warning = '临时配对未能撤销，请重试或在 Orca 的「共享此电脑」中撤销。'
  const unknown = '未能确认创建结果，请先重新检测，并在 Orca 中核对' + name + '和配对状态。'
  const say = (text: string, error = false) => {
    info.textContent = text
    info.classList.toggle('rs-error', error)
  }

  function render() {
    const frozen = busy || reviewing || submitted || found
    agent.disabled = frozen || !catalog?.agents.length
    model.disabled = frozen || !selected()
    permission.disabled = !!fixed || frozen || !selected()?.permissions.length
    effort.disabled = !!fixed || frozen || !currentModel()?.efforts.length
    modelId.disabled = purpose.readOnly = reset.disabled = frozen
    reset.hidden = purpose.value === identity
    get('.rs-custom').hidden = !isCustom()
    get('.rs-warning').hidden = permission.value !== 'full-access'
    review.hidden = !reviewing
    revoke.hidden = !pending
    back.disabled = cancel.disabled = revoke.disabled = busy
    cancel.textContent = reviewing ? '返回修改' : '取消'
    refresh.disabled = checking || busy || reviewing
    native.hidden = !bot.manual || reviewing || submitted || pending || found
    native.disabled = busy || checking || unavailable
    create.disabled = busy || checking || unavailable || pending || !selected() || submitted || !purpose.value.trim() ||
      (isCustom() && !modelId.value.trim()) || (!!fixed && !currentModel())
    create.textContent = busy ? '处理中…' : submitted ? '等待确认' : reviewing ? '连接并创建' : '创建'
  }
  function fill(select: HTMLSelectElement, choices: Choice[], title = '跟随 Orca', previous = '') {
    select.replaceChildren(new Option(title, ''), ...choices.map(item => new Option(item.label, item.id)))
    if (choices.some(item => item.id === previous)) select.value = previous
  }
  function updateModel(previous = '') {
    const levels = currentModel()?.efforts ?? []
    if (!fixed) fill(effort, levels, '跟随 Orca', previous)
    render()
  }
  function updateAgent(keep = false) {
    const a = selected()
    if (fixed) {
      const previous = keep ? model.value : fixed.preferredModel
      model.replaceChildren(...(a?.models ?? []).map(m => new Option(m.label, m.id)))
      if (previous && a?.models.some(m => m.id === previous)) model.value = previous
      render()
      return
    }
    fill(model, [...(a?.models ?? []), { id: custom, label: '自定义模型…' }], '聊天默认', keep ? model.value : '')
    fill(permission, (a?.permissions ?? []).map(id => ({ id, label: permissions[id] ?? id })), '跟随 Orca',
      keep ? permission.value : '')
    updateModel(keep ? effort.value : '')
  }
  async function loadChoices() {
    try {
      const data = await bot.request<Options>('/options', signal)
      if (signal.aborted) return
      if (!Array.isArray(data.agents)) throw Error('请更新 ' + workspace + ' 服务后重试。')
      catalog = data
      pending = data.pendingDisconnect
      const before = agent.value
      agent.replaceChildren(...data.agents.map(a => new Option(agentName(a.id) +
        (a.id === data.defaultAgent ? '（默认）' : ''), a.id)))
      if (data.agents.some(a => a.id === before)) agent.value = before
      else if (data.agents.some(a => a.id === data.defaultAgent)) agent.value = data.defaultAgent
      updateAgent(before === agent.value)
      if (pending) say(warning, true)
      else if (!selected()) say(fixed?.unavailable ?? 'Orca 没有可用的智能体，请在 Orca 中启用后重新检测。', true)
      else if (!submitted && !unavailable) say('')
    } catch (e) {
      if (!signal.aborted) say((e as Error).message + ' 可重新检测' + (bot.manualLabel ? '或' + bot.manualLabel : '') + '。', true)
    }
    render()
  }

  return new Promise(resolve => {
    function finish(ok = false) {
      if (signal.aborted) return
      life.abort()
      clearTimeout(timer)
      clearTimeout(copyTimer)
      dialog.close()
      dialog.remove()
      resolve(ok)
    }
    function schedule() {
      clearTimeout(timer)
      if (signal.aborted || found || Date.now() >= deadline) return
      timer = window.setTimeout(() => {
        if (document.hidden || nativeOpen || busy || reviewing || checking) schedule()
        else void detect()
      }, 5000)
    }
    async function detect(manual = false) {
      if (signal.aborted || busy || checking) return
      checking = true
      render()
      try {
        const next = await bot.check(signal)
        if (signal.aborted || nativeOpen || reviewing || busy) return
        const retry = unavailable && next.state === 'missing'
        unavailable = next.state === 'unavailable'
        if (next.state === 'ready') {
          found = true
          if (!pending) return finish(true)
          say(warning, true)
        } else if (unavailable && !pending) {
          say(submitted ? next.hint + ' ' + unknown : next.hint, true)
        } else if (!pending && (manual || retry)) {
          if (submitted) say(unknown, true)
          else await loadChoices()
        }
      } catch {
        unavailable = true
        if (!signal.aborted && !pending) say('无法检测' + name + '，请检查本机 Orca 后重新检测。', true)
      } finally {
        checking = false
        if (!signal.aborted) { render(); schedule() }
      }
    }
    async function submit() {
      const fields = {
        confirm: true, purpose: purpose.value.trim(), agent: agent.value,
        model: (isCustom() ? modelId.value.trim() : model.value) || undefined,
        effort: fixed?.effort.id ?? (effort.value || undefined),
        permissionMode: fixed?.permission ?? (permission.value || undefined),
      }
      busy = true
      reviewing = false
      submitted = true
      say('正在连接本机 Orca 并创建' + name + '…')
      render()
      try {
        const result = await bot.request<Outcome>('/create', signal, fields)
        if (signal.aborted) return
        pending = result.pendingDisconnect
        if (pending) say(warning, true)
        else if (result.state === 'created' || result.state === 'existing') say('正在核对本机' + name + '…')
        else if (result.state === 'rejected' || result.state === 'unavailable') {
          submitted = false
          say(result.state === 'rejected' ? 'Orca 未接受这些配置，请检查后重试。' : '请检查本机 Orca 是否可用，然后重新检测。', true)
        } else say(unknown, true)
      } catch {
        if (signal.aborted) return
        say(unknown, true)
      }
      busy = false
      render()
      deadline = Date.now() + 180000
      await detect()
    }
    function leave() {
      if (busy) return
      if (reviewing) {
        reviewing = false
        render()
        create.focus()
      } else finish(found)
    }
    create.onclick = event => {
      if (!event.isTrusted || window !== top || event.detail > 1 || create.disabled || nativeOpen) return
      if (reviewing) return void submit()
      reviewing = true
      say('')
      render()
      review.scrollIntoView({ block: 'nearest' })
      cancel.focus({ preventScroll: true })
    }
    revoke.onclick = async event => {
      if (!event.isTrusted || !pending || busy) return
      busy = true
      render()
      try {
        const result = await bot.request<{ pendingDisconnect: boolean }>('/create/disconnect', signal, { confirm: true })
        pending = result.pendingDisconnect !== false
      } catch { pending = true }
      if (signal.aborted) return
      busy = false
      if (!pending && found) return finish(true)
      say(pending ? warning : '已撤销临时配对。', pending)
      render()
      if (!pending) void detect(true)
    }
    native.onclick = async () => {
      if (!bot.manual || nativeOpen || reviewing || busy) return
      nativeOpen = true
      const ready = await bot.manual(purpose.value, signal)
      nativeOpen = false
      if (signal.aborted) return
      if (ready) finish(true)
      else void detect()
    }
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(purpose.value)
        copy.replaceChildren(icon(Check))
        clearTimeout(copyTimer)
        copyTimer = window.setTimeout(() => copy.replaceChildren(icon(Copy)), 1100)
      } catch { purpose.select() }
    }
    agent.onchange = () => { modelId.value = ''; updateAgent() }
    model.onchange = () => updateModel()
    permission.onchange = purpose.oninput = modelId.oninput = render
    reset.onclick = () => { purpose.value = identity; render() }
    cancel.onclick = back.onclick = leave
    dialog.oncancel = event => { event.preventDefault(); leave() }
    refresh.onclick = () => { deadline = Date.now() + 180000; void detect(true) }
    parent.addEventListener('abort', () => finish(), { once: true, signal })
    agent.add(new Option('正在读取…', ''))
    updateAgent()
    host.append(dialog)
    dialog.showModal()
    void loadChoices()
    schedule()
  })
}
