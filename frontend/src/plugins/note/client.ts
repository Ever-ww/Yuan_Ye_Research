import { sideClient } from '../../shared/side-client'
import type { AgentPrompt } from '../../shared/agent-prompts'

export type Message = { role: 'user' | 'assistant', text: string, timestamp?: number }
type State = {
  messages: Message[], busy: boolean, live?: boolean, agent?: string, model?: string, effort?: string,
  prompt?: AgentPrompt, snapshot?: string, status?: string,
}
type StreamEvent =
  | { type: 'status' | 'snapshot' | 'delta' | 'done', text: string }
  | { type: 'prompt', prompt: AgentPrompt | null }
  | { type: 'error', detail: string }

export function noteClient(signal: AbortSignal) {
  const client = sideClient<StreamEvent>('/api/note/agent', signal, '小记暂时不可用，请检查 Note 服务。')
  async function state(): Promise<State> {
    const data = await client.json<State>('')
    if (!Array.isArray(data.messages) || typeof data.busy !== 'boolean') throw Error()
    return data
  }
  async function command(operation: '/stop' | '/new' | '/answer', body = {}) {
    const result = await client.json<{ok:boolean}>(operation, body)
    if (!result?.ok) throw Error('未确认操作结果。')
  }
  return { ...client, state, command }
}
