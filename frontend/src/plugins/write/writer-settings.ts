import { ChevronRight, ExternalLink } from 'lucide'
import { agentDestination, orcaLinks } from '../../shared/orca'
import { botSkillList } from '../../shared/bot-skills'
import { button, div, el, icon, link } from './ui'
import {
  changeLive, detect, publishLive, publishWriter, setupWriter,
  showPlug, watchWriter, type Status,
} from './writer-bot'
import './writer-settings.css'

export function writerSettings(signal: AbortSignal) {
  const row = el('details', 'ww-writer-settings')
  row.open = true
  const summary = el('summary')
  const tag = el('span', 'ww-bot-state', '正在检测…')
  tag.setAttribute('role', 'status')
  summary.append(icon(ChevronRight), el('span', '', 'Orca · 小编'), tag)
  const form = el('form')
  form.setAttribute('aria-label', 'Orca · 小编 配置')
  const links = div('ww-row wrap ww-bot-links')
  for (const [name, url] of orcaLinks) {
    const a = link(name, url)
    a.append(icon(ExternalLink, 13))
    links.append(a)
  }
  const destination = el('strong')
  const description = el('p', '', '正在检测小编…')
  const context = el('p', '', '小编能编辑项目文件、编译论文和修复错误。工具审批和问题会显示在输入框上方。')
  destination.hidden = context.hidden = true
  const feedback = el('p', 'ww-bot-feedback')
  feedback.setAttribute('role', 'status')
  const refresh = button('重新检测', undefined, () => check(true), false, 'primary')
  const create = button('创建小编', undefined, setup, false, 'primary')
  create.setAttribute('aria-haspopup', 'dialog')
  const plug = button('连接实时写作', undefined, connect, false, 'ww-bot-plug')
  create.hidden = plug.hidden = true
  const actions = div('ww-row wrap ww-bot-actions', refresh, create, plug)
  const controls = el('fieldset')
  const skills = botSkillList('write', row, signal)
  controls.append(links, destination, description, context, skills.host, actions)
  form.append(controls, feedback)
  row.append(summary, form)

  let status: Status | undefined
  function report(text = '', error = false) {
    feedback.textContent = text
    feedback.classList.toggle('error', error)
  }
  function render() {
    if (!status) return
    const {bot} = status
    tag.textContent = status.label
    tag.classList.toggle('ready', !!bot)
    destination.hidden = context.hidden = !bot
    destination.textContent = bot ? agentDestination(bot.agent, bot.model) : ''
    description.textContent = bot
      ? '在 Orca 修改默认模型后，点「重新检测」。论文中单独选择的模型优先。'
      : status.hint
    create.hidden = status.state !== 'missing' && !status.creationPending
    const title = status.creationPending ? '撤销临时配对' : '创建小编'
    create.textContent = create.title = title
    create.setAttribute('aria-label', title)
    refresh.classList.toggle('primary', create.hidden)
    refresh.classList.toggle('outline', !create.hidden)
    plug.hidden = !bot && !status.connected && !status.pendingDisconnect
    showPlug(plug, status)
  }

  async function check(manual = false) {
    if (manual) skills.refresh()
    controls.disabled = true
    report(manual ? '正在检测小编…' : '')
    try {
      const result = await detect()
      if (signal.aborted) return
      status = result
      render()
      publishLive(result)
      if (manual) publishWriter(result)
      report(result.pendingDisconnect ? '实时配对尚未撤销，请点插头重试。' :
        manual && result.bot ? '小编已就绪。' : '', !!result.pendingDisconnect)
    } finally { controls.disabled = false }
  }

  async function setup() {
    if (!status || controls.disabled) return
    controls.disabled = true
    report()
    try {
      await setupWriter(row, signal, status.purpose)
      if (!signal.aborted) await check(true)
    } catch (error) {
      report((error as Error).message, true)
    } finally { controls.disabled = false }
  }

  async function connect() {
    if (!status || controls.disabled) return
    controls.disabled = true
    report()
    try {
      const message = await changeLive(status, () => signal.aborted)
      if (!signal.aborted) report(message, status.pendingDisconnect)
    } catch (error) {
      if (!signal.aborted) report((error as Error).message, true)
    } finally { controls.disabled = false }
  }

  watchWriter(signal, state => {
    if (!status) return
    Object.assign(status, state)
    render()
    report()
  })
  void check()
  return row
}
