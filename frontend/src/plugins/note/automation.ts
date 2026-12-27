import { CalendarClock, X } from 'lucide'
import { noteClient } from './client'
import { tool } from './split'
import './settings.css'
import './automation.css'

type PaperActivity = {
  state: 'idle' | 'running' | 'waiting' | 'blocked'
  hint?: string
  completed: number
  revision: number
}
type Automation = {
  bot: keyof typeof botHints
  initialized: boolean
  papers: boolean
  paper: PaperActivity
  diary: {
    state: 'ready' | 'missing' | 'unavailable' | 'conflict' | 'unknown'
    enabled: boolean
    loaded?: boolean
    time: string
    running?: boolean
    hint?: string
  }
  hint?: string
}

const changes = new EventTarget()
const botHints = {
  ready: '',
  missing: '请先在 Note 设置中创建小记。创建后默认订阅 Read 新论文。若需整理此前导入的论文，请在 Read 文献库开启自动补全。',
  unavailable: '小记暂不可用，设置已保留。恢复连接后会继续处理订阅期间导入的论文。',
  conflict: '本机有多个同名小记。请在 Orca 中核对，只保留一个名为「小记」的 Bot，再重新检测。',
}
const activity = { running: '正在整理论文', waiting: '等待处理论文', blocked: '整理论文需要协助', idle: '' }
const validTime = /^([01]\d|2[0-3]):[0-5]\d$/

async function request(parent: AbortSignal, body?: object) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(body ? 60000 : 18000)])
  const data = await noteClient(signal).json<Automation>('/automation', body)
  // Older YY services may return an unrelated response. Never infer consent or
  // build a writable form from defaults when the actual settings are unknown.
  if (typeof data?.initialized !== 'boolean' || !Object.hasOwn(botHints, data.bot) || typeof data.papers !== 'boolean' ||
      typeof data.diary?.enabled !== 'boolean' || !validTime.test(data.diary.time) ||
      !['ready', 'missing', 'unavailable', 'conflict', 'unknown'].includes(data.diary.state) ||
      !Object.hasOwn(activity, data.paper?.state)) throw Error('请更新并重启 YY 后再试。')
  return data
}

// A saved schedule alone doesn't tell us whether Orca loaded the skill.
export function diarySkillStatus(target: HTMLElement, signal: AbortSignal) {
  let generation = 0, ready = false
  function display(data?: Automation) {
    const plan = data?.bot === 'ready' && data.diary.state === 'ready' ? data.diary : undefined
    const state = !plan ? '状态未知' : !plan.enabled ? '未启用（每日总结已关闭）'
      : plan.loaded === true ? '已加载' : plan.loaded === false ? '未加载' : '加载状态未知'
    target.textContent = 'yy-agent-diary · ' + state
  }
  changes.addEventListener('settings', event => {
    if (!ready) return
    generation++
    display((event as CustomEvent<Automation>).detail)
  }, { signal })
  return (enabled: boolean) => {
    if (enabled === ready) return
    ready = enabled
    const id = ++generation
    if (!ready) return
    target.textContent = 'yy-agent-diary · 正在检测…'
    void request(signal).catch(() => undefined).then(data => {
      if (!signal.aborted && generation === id) display(data)
    })
  }
}

export function automationButton(signal: AbortSignal, text = false) {
  const button = tool('小记自动化', CalendarClock, text)
  button.hidden = true
  button.className = 'yn-automation-button'
  button.setAttribute('aria-haspopup', 'dialog')
  button.onclick = () => openAutomation(signal)
  return button
}

export function chatAutomation(signal: AbortSignal, refresh: () => void) {
  const button = automationButton(signal)
  const welcome = document.createElement('div')
  welcome.className = 'yn-automation-welcome'
  welcome.hidden = true
  welcome.innerHTML = '<strong>让小记每天整理科研日记？</strong><p></p>' +
    '<button type="button" aria-haspopup="dialog">设置自动化</button><button type="button">稍后</button>'
  const [setup, later] = welcome.querySelectorAll('button')
  let dismissed = false, generation = 0, timer = 0, diaryReady = false
  let revision: number | undefined
  setup.onclick = () => openAutomation(signal)
  later.onclick = () => { dismissed = welcome.hidden = true; button.focus() }

  function update(paper: PaperActivity) {
    if (!Object.hasOwn(activity, paper?.state) || !Number.isFinite(paper.revision)) return
    if (revision !== undefined && revision !== paper.revision) refresh()
    revision = paper.revision
    button.dataset.activity = paper.state
    button.title = ['小记自动化', paper.hint || activity[paper.state]].filter(Boolean).join(' · ')
    button.setAttribute('aria-description', paper.hint || activity[paper.state])
  }
  function display(data: Automation) {
    if (button.hidden || signal.aborted) return
    diaryReady = data.diary.state === 'ready' && data.diary.enabled && data.diary.loaded === true
    update(data.paper)
    welcome.hidden = dismissed || data.bot !== 'ready' || data.diary.state !== 'ready' ||
      data.initialized || data.diary.enabled
    welcome.querySelector('p')!.textContent = (data.papers ? '小记已订阅 Read 新论文，将生成论文笔记和引用。' : '') +
      '开启每日总结后，小记会加载日记技能。自动化任务会将内容发送给小记使用的模型，可能产生费用。'
    clearTimeout(timer)
    timer = window.setTimeout(poll, 15000, ++generation)
  }
  changes.addEventListener('settings', event => display((event as CustomEvent<Automation>).detail), { signal })
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })

  // Only inspect activity between explicit settings requests. Don't reload the
  // editor or disturb open notes when the notebook refreshes its index.
  async function poll(id: number) {
    if (signal.aborted || id !== generation) return
    if (!document.hidden) {
      try {
        const client = noteClient(AbortSignal.any([signal, AbortSignal.timeout(7000)]))
        const paper = await client.json<PaperActivity>('/automation/activity')
        if (!signal.aborted && id === generation) update(paper)
      } catch { /* A temporary service interruption should not block chat. */ }
    }
    if (!signal.aborted && id === generation) timer = window.setTimeout(poll, 15000, id)
  }
  async function detect(ready: boolean) {
    const id = ++generation
    clearTimeout(timer)
    button.hidden = !ready
    diaryReady = false
    if (!ready) { welcome.hidden = true; return }
    try {
      const data = await request(signal)
      if (signal.aborted || id !== generation) return
      display(data)
    } catch {
      if (id !== generation) return
      welcome.hidden = true
      button.title = '小记自动化暂不可用，点击重新检测'
    }
  }
  return { button, welcome, detect, diaryEnabled: () => diaryReady }
}

// The tour reuses the view only. Only the live dialog binds the client and submits.
export function automationView(dialog: HTMLElement) {
  dialog.className = 'yn-settings yn-automation'
  dialog.setAttribute('aria-label', '小记自动化')
  dialog.innerHTML =
    '<header><strong>小记自动化</strong></header>' +
    '<p data-bot aria-live="polite"></p>' +
    '<section hidden><div class="yn-setting"><h3>Read 新论文摘要</h3>' +
      '<button type="button" role="switch" aria-label="Read 新论文摘要" class="plugin-toggle"><span class="switch-thumb"></span></button></div>' +
      '<p>小记会阅读新导入的 PDF，补全 Read 文献信息，在「论文」中生成摘要，在「引用」中保存可引用的证据。每篇论文的引用汇总在一份同名笔记里，可点击链接返回摘要。</p>' +
      '<p data-activity></p><button type="button" data-retry hidden>核对并重试</button></section>' +
    '<section hidden><div class="yn-setting"><h3>Orca 每日总结</h3>' +
      '<button type="button" role="switch" aria-label="Orca 每日总结" class="plugin-toggle"><span class="switch-thumb"></span></button></div>' +
      '<p>汇总本机 Orca 中有权读取的全部聊天，包括项目和 Bot 对话。从启用当天开始，按日期存入「个人笔记 / Agent日记」，自动补记遗漏的日期。</p>' +
      '<p data-skill></p>' +
      '<div class="yn-setting"><label>每天 <input type="time" aria-label="每日总结时间" required> 本地时间</label>' +
      '<button type="button" data-run hidden>立即补记</button></div><p data-diary></p></section>' +
    '<p data-privacy hidden>启用后，论文或聊天内容将发送给小记使用的模型，可能产生费用。首次执行可能需要在 Orca 批准文件或命令访问。</p>' +
    '<p aria-live="polite" data-message></p><footer><button type="button" data-reload>重新检测</button>' +
    '<button type="button" data-cancel>取消</button><button type="button" data-save>保存</button></footer>'
}

export function openAutomation(parent: AbortSignal) {
  const controller = new AbortController()
  const signal = controller.signal
  const dialog = document.createElement('dialog')
  automationView(dialog)
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!
  const [papers, diary] = dialog.querySelectorAll<HTMLButtonElement>('[role=switch]')
  const time = find<HTMLInputElement>('input')
  papers.dataset.guide = 'note-papers'
  diary.dataset.guide = 'note-diary'
  time.dataset.guide = 'note-time'
  const save = find<HTMLButtonElement>('[data-save]')
  const run = find<HTMLButtonElement>('[data-run]')
  const retry = find<HTMLButtonElement>('[data-retry]')
  const reload = find<HTMLButtonElement>('[data-reload]')
  const message = find('[data-message]')
  const skill = find('[data-skill]')
  const close = tool('关闭自动化设置', X)
  find('header').append(close)
  let data: Automation | undefined
  let busy = false
  const checked = (button: HTMLButtonElement) => button.getAttribute('aria-checked') === 'true'
  function controls() {
    const ready = data?.bot === 'ready' ? data : undefined
    const plan = ready?.diary.state === 'ready' ? ready.diary : undefined
    const changed = ready && (ready.papers !== checked(papers) || ready.diary.enabled !== checked(diary) ||
      (checked(diary) && ready.diary.time !== time.value))
    save.disabled = busy || !ready || (!changed && (ready.initialized || !plan))
    reload.disabled = busy
    diary.disabled = busy || !plan
    time.disabled = diary.disabled || !checked(diary)
    papers.disabled = busy || !ready
    run.hidden = !plan?.enabled || plan.loaded === false || !checked(diary)
    run.disabled = busy || !!changed || !!plan?.running
    run.textContent = plan?.running ? '正在补记…' : '立即补记'
    retry.hidden = ready?.paper.state !== 'blocked' || !checked(papers)
    retry.disabled = busy || !!changed
    skill.textContent = !plan ? '' : !checked(diary)
      ? '开启每日总结时，小记会加载日记技能。关闭后会卸载技能，保留已有日记。'
      : plan.enabled ? plan.loaded === false ? '' : '小记已加载日记技能。输入 /日记 可单独整理今天的记录。'
        : '保存后，小记会自动加载日记技能。'
  }
  function render(value: Automation) {
    data = value
    const { paper, diary: cron } = data
    const ready = data.bot === 'ready'
    find('[data-bot]').textContent = botHints[data.bot]
    for (const section of dialog.querySelectorAll<HTMLElement>(':scope > section')) section.hidden = false
    find('[data-privacy]').hidden = false
    time.value = cron.time
    papers.setAttribute('aria-checked', String(data.papers))
    diary.setAttribute('aria-checked', String(cron.enabled))
    find('[data-activity]').textContent = !ready ? '' : paper.hint || (paper.state === 'blocked'
      ? '整理论文需要协助。如需审批，请在 Orca 的小记论文支线中处理。' : activity[paper.state])
    find('[data-diary]').textContent = !ready ? '' : cron.hint || (
      cron.state === 'ready' ? '' : '暂时无法更改每日总结，仍可调整新论文摘要。')
    message.textContent = data.hint || ''
    changes.dispatchEvent(new CustomEvent('settings', { detail: data }))
  }
  async function submit(action?: 'save' | 'run' | 'retry') {
    if (busy || (action && data?.bot !== 'ready')) return
    if (action === 'save' && !time.disabled && !time.reportValidity()) return
    const body = action === 'save'
      ? { action, confirm: true, papers: checked(papers), enabled: checked(diary), time: time.disabled ? data!.diary.time : time.value }
      : action && { action, confirm: true }
    busy = true
    controls()
    message.textContent = !action ? '正在检测自动化设置…' : action === 'save' ? '正在保存…' : '正在提交任务…'
    try {
      const value = await request(signal, body)
      if (signal.aborted) return
      render(value)
      if (action && value.bot === 'ready' && !value.hint) {
        if (action === 'save' && !value.diary.hint) dialog.close()
        else message.textContent = action === 'save' ? '已保存。' : '已提交。稍后可重新检测进度。'
      }
    } catch (error) {
      // An uncertain write must be checked before another action can be sent.
      data = undefined
      const detail = error instanceof Error && error.name === 'Error' ? error.message : ''
      message.textContent = detail || (action ? '未能确认结果，请重新检测。' : '暂时无法获取自动化设置，请重新检测。')
    } finally {
      busy = false
      controls()
    }
  }
  for (const button of [papers, diary]) button.onclick = () => {
    button.setAttribute('aria-checked', String(!checked(button)))
    controls()
  }
  time.oninput = controls
  reload.onclick = () => void submit()
  save.onclick = () => void submit('save')
  run.onclick = () => void submit('run')
  retry.onclick = () => void submit('retry')
  close.onclick = find('[data-cancel]').onclick = () => dialog.close()
  parent.addEventListener('abort', () => dialog.close(), { signal })
  dialog.onclose = () => { controller.abort(); dialog.remove() }
  document.body.append(dialog)
  dialog.showModal()
  void submit()
}
