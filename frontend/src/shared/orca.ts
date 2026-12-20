import type { ProviderSummary } from './translation'

export interface BotStatus {
  state: 'ready' | 'missing' | 'unavailable'
  hint: string
}

export const orcaLinks: [label: string, href: string][] = [
  ['下载 Orca', 'https://orca.dev/download'],
  ['Orca Bot 使用指南', 'https://orca.dev/docs/bots'],
]

export function agentName(id: string) {
  return id ? id[0].toUpperCase() + id.slice(1) : 'Orca 默认 Agent'
}

export function agentDestination(agent: string, model: string, bot?: string) {
  const fallback = bot ? '跟随「' + bot + '」Bot 的默认模型' : '跟随 Orca 默认模型'
  return 'Agent ' + agentName(agent) + ' · ' + (model && model !== 'default' ? '模型 ' + model : fallback)
}

export function botDestination({ agent, models, botMode }: ProviderSummary, name: string) {
  return agentDestination(agent, models[0], botMode === 'native' ? name : undefined)
}
