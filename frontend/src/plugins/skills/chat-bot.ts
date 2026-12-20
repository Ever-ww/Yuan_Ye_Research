import { Bot, Compass, Plus, RefreshCw } from 'lucide'
import { icon, tool } from '../../shared/bot-tools'
import { sideBot, type BotCatalog } from '../../shared/side-bot'
import { sideClient } from '../../shared/side-client'
import { agentDestination, orcaLinks } from '../../shared/orca'
import type { ChatImage } from '../../shared/agent-composer'
import type { AgentPrompt } from '../../shared/agent-prompts'
import { botSkillList } from '../../shared/bot-skills'

export type Selection = { agent?: string; model?: string; effort?: string }
export type Activity = { id: number; label: string; status: string; links: string[] }
export type Message = {
  role: 'user' | 'assistant'; text: string; timestamp: number; tools?: Activity[]
  steer?: boolean; failed?: boolean; file?: string; images?: number
}
export type Draft = { instruction: string; images: ChatImage[]; attachment?: { name: string; content: string } }
export type Request = Draft & { live: boolean; selection?: Selection }
export type Snapshot = {
  session: string; messages: Message[]; selection?: Selection; busy: boolean; run?: string
  sessions: {id: string; title: string; waiting?: boolean; busy: boolean}[]
  tools?: Activity[]; status?: string; snapshot?: string; prompt?: AgentPrompt; live?: boolean; steer?: boolean
}
type StreamEvent =
  | {type: 'accepted'; id: string} | {type: 'status' | 'delta' | 'done'; text: string}
  | {type: 'tool'; tool: Activity} | {type: 'prompt'; prompt: AgentPrompt | null}
  | {type: 'error'; detail: string} | {type: 'steer'; ready: boolean}

export function client(signal: AbortSignal, session?: string) {
  return sideClient<StreamEvent>('/api/skills/agent', signal, '小技暂时不可用，请检查 Skills 服务。', session)
}

export const bot = sideBot('小技', 'Skills', '科研技能检索', Compass,
  (path, signal, body) => client(signal).json(path, body))

export function setup(root: HTMLElement, signal: AbortSignal, update: (catalog: BotCatalog) => void) {
  const refresh = tool('重新检测小技', RefreshCw)
  refresh.className = 'yn-recheck'
  refresh.onclick = async () => {
    refresh.disabled = true
    try { await bot.detectBot() } finally { refresh.disabled = false }
  }
  const create = tool('创建小技', Plus, true)
  create.hidden = true
  bot.watchBot(signal, catalog => {
    const label = catalog.pendingDisconnect ? '处理临时配对' : '创建小技'
    create.setAttribute('aria-label', label)
    create.title = label
    create.replaceChildren(icon(catalog.pendingDisconnect ? RefreshCw : Plus), label)
    create.hidden = catalog.state !== 'missing' && !catalog.pendingDisconnect
    create.onclick = async () => {
      create.disabled = true
      try { await bot.createBot(root, signal, catalog) }
      finally { create.disabled = false }
    }
    update(catalog)
  })
  return { refresh, create }
}

export function mountBotSettings(root: HTMLElement) {
  const controller = new AbortController()
  const card = document.createElement('details')
  card.className = 'ys-bot-settings'
  card.open = true
  card.innerHTML = '<summary><strong>Orca · 小技</strong><span role="status">正在检测…</span></summary>' +
    '<div class="ys-bot-links"></div><strong data-model></strong><p></p><div class="ys-bot-actions"></div>'
  card.querySelector('strong')!.prepend(icon(Bot))
  for (const [label, href] of orcaLinks) {
    const link = document.createElement('a')
    link.textContent = label + ' ↗'
    link.href = href
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    card.querySelector('.ys-bot-links')!.append(link)
  }
  const skills = botSkillList('finder', card, controller.signal)
  let missing = false
  const { refresh, create } = setup(root, controller.signal, catalog => {
    if (missing && catalog.state === 'ready' && !catalog.pendingDisconnect) skills.refresh()
    missing = catalog.state === 'missing' || !!catalog.pendingDisconnect
    card.querySelector('span')!.textContent = catalog.pendingDisconnect ? '待撤销临时配对'
      : catalog.state === 'ready' ? 'Orca 原生 Bot' : catalog.state === 'missing' ? '未创建' : '暂不可用'
    card.querySelector('[data-model]')!.textContent = catalog.state === 'ready'
      ? agentDestination(catalog.agent || '', catalog.model || '', '小技') +
        (catalog.effort ? ' · 思考强度 ' + catalog.effort : '') : ''
    card.querySelector('p')!.textContent = catalog.state === 'ready'
      ? '小技使用 Orca 提供的工具查找科研技能。提问、所选附件与本地匹配的公开仓库名会发送给所选模型。下载和启用需另行确认。'
      : catalog.hint
  })
  card.querySelector('.ys-bot-actions')!.before(skills.host)
  refresh.addEventListener('click', () => skills.refresh())
  refresh.append('重新检测')
  card.querySelector('.ys-bot-actions')!.append(create, refresh, bot.plug(controller.signal))
  root.append(card)
  void bot.detectBot()
  return () => { controller.abort(); card.remove() }
}
