import { agentPrompts, type AgentPrompt, type BlockedOn } from '../../shared/agent-prompts'
import { api } from './ui'
import './writer-prompt.css'

export type { BlockedOn } from '../../shared/agent-prompts'

export function writerPrompts(projectPath: string, signal: AbortSignal) {
  const panel = agentPrompts('小编', signal, async (answer, turnId) => {
    const result = await api<{accepted: boolean}>(projectPath + '/assistant/respond',
      {turnId, ...answer}, 'POST', signal)
    if (!result.accepted) throw Error()
  })
  return {
    ...panel,
    show(turnId: string, reason: BlockedOn, card?: AgentPrompt) {
      panel.show(card ?? null, turnId, reason)
    },
  }
}
