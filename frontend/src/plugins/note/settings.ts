import { ChevronRight, ExternalLink, PanelLeft, Network } from 'lucide'
import { isPluginEnabled, openPlugin } from '../contract'
import { agentDestination, orcaLinks } from '../../shared/orca'
import { botSkillList } from '../../shared/bot-skills'
import { createBot, detectBot, plug, watchBot, type Catalog } from './bot'
import { layout, changeLayout, watchLayout } from './layout'
import { mcpSettings } from './mcp-settings'
import { automationButton, diarySkillStatus, openAutomation } from './automation'
import { icon } from './split'
import { ensureNote, noteOrigin } from './service'
import './settings.css'

export function mount(host: HTMLElement) {
  const controller = new AbortController()
  const root = document.createElement('div')
  root.className = 'yn-settings'
  root.innerHTML = `
    <details open class="yn-bot-settings">
      <summary><strong>Orca · 小记</strong><span role="status">正在检测…</span></summary>
      <div class="yn-config">
        <div class="yn-links"></div>
        <strong data-model hidden></strong>
        <p data-info></p>
        <div class="yn-controls"><button type="button" data-check>重新检测</button>
        <button type="button" data-create hidden>创建小记</button>
        <button type="button" data-open hidden>打开小记</button></div>
      </div>
    </details>
    <section>
      <h3>聊天分栏</h3>
      <div class="yn-setting"><span>显示小记</span>
        <button type="button" role="switch" aria-label="显示小记" class="plugin-toggle"><span class="switch-thumb"></span></button>
      </div>
      <div class="yn-setting"><span data-width>分栏宽度</span>
        <button type="button" data-reset>恢复默认宽度</button>
      </div>
    </section>
    <section>
      <h3>笔记库与 Wiki</h3>
      <p>「总结当前笔记」只在对话里显示摘要。「整理 Wiki」会根据元数据、论文、方法和引用，在 Wiki 目录中更新索引、主题和来源链接。</p>
      <p>小记会按 Orca 工具权限读取笔记，相关内容可能发送给所选模型。</p>
      <a data-library target="_blank" rel="noopener noreferrer">独立打开笔记库</a>
    </section>`
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!
  const status = find('[role=status]')
  const model = find('[data-model]')
  const builtin = document.createElement('div')
  builtin.className = 'yy-bs-row'
  builtin.hidden = true
  builtin.innerHTML = '<div class="yy-bs-label">内置技能</div><div class="yy-bs-builtin"><div data-markdown></div><div data-diary></div></div>'
  const skills = botSkillList('note', find<HTMLDetailsElement>('.yn-bot-settings'), controller.signal, builtin)
  find('.yn-controls').before(skills.host)
  const markdown = find('[data-markdown]')
  const diary = diarySkillStatus(find('[data-diary]'), controller.signal)
  const info = find('[data-info]')
  const create = find<HTMLButtonElement>('[data-create]')
  const open = find<HTMLButtonElement>('[data-open]')
  const automation = automationButton(controller.signal, true)
  find('.yn-controls').append(automation, plug(controller.signal))
  const check = find<HTMLButtonElement>('[data-check]')
  const toggle = find<HTMLButtonElement>('[role=switch]')
  const library = find<HTMLAnchorElement>('[data-library]')
  const width = find('[data-width]')
  const reset = find<HTMLButtonElement>('[data-reset]')
  find('summary').prepend(icon(ChevronRight, 16))
  const titles = root.querySelectorAll('h3')
  titles[0].prepend(icon(PanelLeft, 16))
  titles[1].prepend(icon(Network, 16))
  const mcp = mcpSettings(controller.signal)
  find('.yn-bot-settings').after(mcp.root)
  library.href = noteOrigin + '/'
  library.append(icon(ExternalLink, 13))
  library.hidden = true
  for (const [name, url] of orcaLinks) {
    const link = document.createElement('a')
    link.href = url
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.append(name, icon(ExternalLink, 13))
    find('.yn-links').append(link)
  }
  function showLayout() {
    const narrow = (document.querySelector('.workspace')?.clientWidth || window.innerWidth) < 720
    toggle.setAttribute('aria-checked', String(!(layout.collapsed ?? narrow)))
    width.textContent = '分栏宽度 · ' + (layout.width ? Math.round(layout.width) + ' px' : '自动')
    reset.disabled = !layout.width
  }
  toggle.onclick = () => changeLayout({ collapsed: toggle.getAttribute('aria-checked') === 'true' })
  reset.onclick = () => changeLayout({ width: 0 })
  open.onclick = () => {
    changeLayout({ collapsed: false })
    openPlugin(root, 'note')
  }
  let catalog: Catalog | undefined
  let servicesReady = false
  function showBot(bot: Catalog) {
    const created = catalog?.state === 'missing' || catalog?.pendingDisconnect
    catalog = bot
    const ready = bot.state === 'ready'
    status.classList.toggle('ready', ready)
    status.textContent = ready ? 'Orca 原生 Bot' : bot.state === 'missing' ? '未创建' : '暂不可用'
    model.hidden = !ready
    builtin.hidden = !servicesReady || !ready || !!bot.pendingDisconnect
    if (created && !builtin.hidden) skills.refresh()
    diary(!builtin.hidden)
    markdown.textContent = bot.markdown?.state === 'connected'
      ? 'NoteDiscovery-markdown · 已加载'
      : bot.markdown?.hint || 'NoteDiscovery-markdown · 加载状态未知'
    model.textContent = ready ? agentDestination(bot.agent || '', bot.model || '', '小记') +
      (bot.effort ? ' · 思考强度 ' + bot.effort : '') : ''
    info.textContent = bot.pendingDisconnect ? '临时配对尚未撤销，请重试撤销。' :
      ready && host.dataset.section === 'create-xiaoji' ? '小记已就绪。关闭设置后，可在 Read 文献库开启历史论文自动补全。' :
      ready ? '输入框下方可切换 Harness、模型和思考强度，只影响当前对话。插头控制下一条消息是否流式显示。'
      : bot.state === 'missing' ? '创建小记后会自动加载 NoteDiscovery-markdown，默认订阅 Read 新论文，生成笔记和引用。论文内容将发送给小记使用的模型，可能产生费用。每日总结需单独开启。' : bot.hint
    create.hidden = bot.state !== 'missing' && !bot.pendingDisconnect
    create.textContent = bot.pendingDisconnect ? '处理临时配对' : '创建小记'
    open.hidden = !ready || !!bot.pendingDisconnect
    mcp.detect(servicesReady && !open.hidden)
  }
  watchBot(controller.signal, showBot)
  async function showCreation() {
    if (!catalog || create.disabled || create.hidden) return
    create.disabled = true
    try { await createBot(root, controller.signal, catalog) }
    finally { create.disabled = false }
  }
  create.onclick = showCreation
  const unwatch = watchLayout(showLayout)
  window.addEventListener('resize', showLayout, { signal: controller.signal })
  async function detect(section?: string) {
    servicesReady = false
    mcp.detect(false)
    check.disabled = true
    status.textContent = '正在检测…'
    status.classList.remove('ready')
    diary(false)
    builtin.hidden = automation.hidden = create.hidden = open.hidden = model.hidden = true
    info.textContent = ''
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])
    const get = async (path: string) => {
      const response = await fetch(path, { cache: 'no-store', redirect: 'error', signal })
      if (!response.ok) throw Error()
      return response.json()
    }
    const shortcut = section === 'create-xiaoji' || section === 'xiaoji-automation'
    const visit = shortcut && isPluginEnabled('note')
    const [running, orca] = await Promise.all([
      ensureNote(visit ? controller.signal : signal, visit ? 'visit' : 'check').then(() => true, () => false),
      get('/api/orca/status').catch(() => null),
    ])
    if (controller.signal.aborted) return
    library.hidden = !running
    servicesReady = running && orca?.available === true
    if (running) await detectBot()
    if (controller.signal.aborted) return
    if (!servicesReady) {
      status.classList.remove('ready')
      status.textContent = !running ? 'Note 未运行' : orca?.available === false ? 'Orca 未运行' : '暂不可用'
      info.textContent = running && orca?.available !== false ? '暂时无法确认 Orca 状态，请重新检测。' :
        '请在插件管理中启动 ' + (!running ? 'Note' : 'Orca') + '，然后重新检测。'
      builtin.hidden = open.hidden = model.hidden = true
      create.hidden = !catalog?.pendingDisconnect
    }
    // Keep setup guidance accessible while 小记 is missing or offline.
    automation.hidden = !running
    check.disabled = false
    // Only follow the original shortcut once. A later manual check must not
    // reopen a cancelled dialog or create a second Bot after a stale result.
    if (!visit || !running || !root.closest('dialog[open]')) return
    if (section === 'xiaoji-automation') openAutomation(controller.signal)
    if (section === 'create-xiaoji' && servicesReady && catalog?.state === 'missing' && !catalog.pendingDisconnect)
      void showCreation()
  }
  check.onclick = () => { skills.refresh(); void detect() }
  host.append(root)
  showLayout()
  void detect(host.dataset.section)
  return () => { controller.abort(); unwatch(); root.remove() }
}
