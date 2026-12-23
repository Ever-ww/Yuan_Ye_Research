import { agentRow, commandPriority, inspectEnvironment, type Report } from './diagnostics'
import { mountService } from './manager'
import { mountOrcaSkills } from '../../shared/orca-skills'
import { desktopTimeout, serviceChanged, submitAction } from './service'
import './settings.css'

const scope = {
  'local-default': '本机默认配置 · 仅检查程序位置，不会启动 Agent。',
  missing: '未找到本机默认配置。请先在这台电脑上打开 Orca 桌面端。',
  unavailable: '无法读取本机默认配置。请在 Orca 桌面端核对启动命令。',
  unsupported: '当前环境不支持本机命令检查，请在 Orca 中查看代理状态。',
}
const previewSize = 3

export function mount(container: HTMLElement) {
  const root = document.createElement('div')
  root.className = 'agent-settings'
  root.innerHTML = `
    <div class="runtime-service"></div>
    <details class="yy-orca-settings" data-guide="agent-shared">
      <summary>共享技能 · Orca 工作区</summary>
      <div data-guide="agent-shared-open"></div>
    </details>
    <section class="command-checks" data-guide="agent-checks" aria-labelledby="commands-title">
      <header>
        <h3 id="commands-title">Agent 启动命令</h3>
        <button type="button" name="check">
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="M17 8a7 7 0 1 0-.8 5M17 3v5h-5"/>
          </svg><span>重新检测</span>
        </button>
      </header>
      <p class="command-scope"></p>
      <div class="command-filter" hidden>
        <span></span>
        <input type="search" aria-label="搜索 Agent" placeholder="搜索 Agent" aria-controls="agent-commands" hidden>
        <button type="button" name="expand" aria-expanded="false" aria-controls="agent-commands"></button>
      </div>
      <ul id="agent-commands"></ul>
      <p class="command-empty" role="status" hidden>没有匹配的 Agent</p>
      <p class="check-result" role="status"></p>
    </section>
    <section class="command-guide" aria-labelledby="guide-title">
      <div>
        <h3 id="guide-title">恢复默认命令</h3>
        <p>在桌面端打开「设置 → AI 能力 → 代理」，展开对应的 Agent，点击「命令」旁的「重置」，再回到此处复检。</p>
      </div>
      <button name="desktop" type="button" disabled>打开 Orca 桌面端
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 15 15 5M5 5h10v10"/></svg>
      </button>
    </section>
    <p class="desktop-note" role="status" hidden></p>`
  container.append(root)
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!
  const desktop = find<HTMLButtonElement>('[name="desktop"]')
  const check = find<HTMLButtonElement>('[name="check"]')
  const list = find('#agent-commands')
  const filter = find('.command-filter')
  const count = find('.command-filter span')
  const expand = find<HTMLButtonElement>('[name="expand"]')
  const search = find<HTMLInputElement>('.command-filter input')
  const empty = find('.command-empty')
  const caption = find('.command-scope')
  const result = find('.check-result')
  const note = find('.desktop-note')
  const lifetime = new AbortController()
  const { signal } = lifetime
  const skills = find<HTMLDetailsElement>('.yy-orca-settings')
  skills.ontoggle = () => {
    const panel = skills.querySelector('div')!
    if (skills.open && !panel.childElementCount) mountOrcaSkills(panel,signal)
  }
  let opening = false
  let recheckOnFocus = false
  let busy = false
  let report: Report | undefined
  let expanded = false
  let agents: Report['agents'] = []

  function filterCommands() {
    const query = search.value.trim().toLowerCase()
    let visible = 0
    agents.forEach(({ id, name }, index) => {
      const row = list.children[index] as HTMLElement
      row.hidden = expanded ? !`${name} ${id}`.toLowerCase().includes(query) : index >= previewSize
      if (!row.hidden) visible++
    })
    list.scrollTop = 0
    empty.hidden = !query || visible > 0
    list.hidden = !empty.hidden
  }

  function setExpanded(value: boolean) {
    expanded = value
    expand.textContent = expanded ? '收起列表' : `查看全部 ${agents.length} 项`
    expand.setAttribute('aria-expanded', String(expanded))
    list.classList.toggle('expanded', expanded)
    count.hidden = expanded
    search.hidden = !expanded
    if (!expanded) search.value = ''
    filterCommands()
  }

  function showCommands() {
    const profile = report?.profile ?? 'unavailable'
    agents = report?.agents.slice() ?? []
    filter.hidden = agents.length <= previewSize
    if (!filter.hidden) agents.sort((a, b) => commandPriority(a) - commandPriority(b))
    count.textContent = profile === 'local-default'
      ? `已找到 ${agents.filter(a => a.status === 'found').length} 项` : '配置未知'
    list.replaceChildren(...agents.map(agent => agentRow(agent, profile)))
    setExpanded(expanded && !filter.hidden)
  }
  expand.onclick = () => setExpanded(!expanded)
  search.oninput = filterCommands

  function updateButtons() {
    check.disabled = opening || root.getAttribute('aria-busy') === 'true'
    desktop.disabled = check.disabled || busy || report?.desktop.installed !== true
  }

  const service = mountService(find('.runtime-service'), state => {
    busy = Boolean(state?.operation)
    updateButtons()
  })
  async function inspect() {
    if (signal.aborted || check.disabled) return
    note.hidden = true
    root.setAttribute('aria-busy', 'true')
    updateButtons()
    if (!report) service.showVersion('检测中…')
    caption.textContent = '正在检查本机 Orca 配置与启动命令…'
    result.textContent = report ? '正在更新上次结果…' : ''
    result.removeAttribute('data-warning')
    try {
      const next = await inspectEnvironment(signal)
      if (signal.aborted) return
      report = next
      const app = next.desktop
      service.showVersion(app.version ? 'v' + app.version : app.installed === false ? '未安装' : '未知')
      caption.textContent = scope[next.profile]
      showCommands()
      const problems = next.agents.filter(a => a.status === 'invalid' || a.status === 'missing').length
      const time = new Date().toLocaleTimeString('zh-CN', { hour12: false })
      const summary = next.profile !== 'local-default' ? '未能检查启动命令'
        : problems ? `发现 ${problems} 项启动命令异常` : '已完成本机检查'
      result.toggleAttribute('data-warning', problems > 0)
      result.textContent = `${summary} · ${time}`
      if (app.error || app.installed === false) {
        note.hidden = false
        note.textContent = app.error || '请先在 Agent 页面按提示安装 Orca。'
      }
    } catch {
      if (signal.aborted) return
      report = undefined
      showCommands()
      service.showVersion('未知')
      caption.textContent = ''
      result.setAttribute('data-warning', '')
      result.textContent = '未收到检测结果。请确认 YY 本机服务已更新并运行，再点「重新检测」。'
    } finally {
      root.setAttribute('aria-busy', 'false')
      updateButtons()
    }
  }

  async function openDesktop() {
    if (desktop.disabled) return
    opening = true
    updateButtons()
    note.hidden = false
    note.textContent = '正在检查本机服务并打开 Orca 桌面端…'
    const error = await submitAction('desktop', AbortSignal.timeout(desktopTimeout))
    serviceChanged.dispatchEvent(new Event('change'))
    if (signal.aborted) return
    opening = false
    updateButtons()
    service.refresh()
    note.textContent = error || '已请求打开桌面端。修改后回到这里，点击「重新检测」核对结果。'
    recheckOnFocus = !error
  }
  function recheck() {
    if (check.disabled) return
    recheckOnFocus = false
    service.refresh()
    void inspect()
  }
  window.addEventListener('focus', () => { if (recheckOnFocus) recheck() }, { signal })
  check.addEventListener('click', recheck, { signal })
  desktop.addEventListener('click', openDesktop, { signal })
  void inspect()
  return () => {
    lifetime.abort()
    service.dispose()
    root.remove()
  }
}
