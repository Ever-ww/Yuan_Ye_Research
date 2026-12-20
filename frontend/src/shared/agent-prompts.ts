import { MessageCircleQuestion, ShieldCheck } from 'lucide'
import { approvalFields, questionFields, div, el, icon, type PromptResponse, type AgentPrompt } from './agent-prompt-fields'
import './agent-prompts.css'

export type { AgentPrompt } from './agent-prompt-fields'
export type AgentPromptAnswer = {promptId:string} & PromptResponse

export type BlockedOn = 'permission' | 'question' | ''
type Card = {turnId:string; id:string; fields:HTMLFieldSetElement; locked:boolean}

// A replay of the same prompt must not reset input or unlock a pending decision.
// Only the owner knows how to send a response to the originating conversation.
export function agentPrompts(
  name: string, signal: AbortSignal,
  respond: (body: AgentPromptAnswer, turnId: string) => Promise<void>,
) {
  const root = el('section', 'wa-prompt')
  root.setAttribute('role', 'region')
  root.hidden = true
  let current: Card | undefined
  let suspended = false

  function clear() {
    current = undefined
    root.hidden = true
    root.replaceChildren()
  }
  function suspend(value:boolean) {
    suspended = value
    if (current) current.fields.disabled = value || current.locked
  }
  function show(
    card: AgentPrompt | null, turnId = '',
    reason: BlockedOn = card ? (card.kind === 'approval' ? 'permission' : 'question') : '',
  ) {
    if (signal.aborted || !reason) return clear()
    const approval = reason === 'permission'
    const title = approval ? '工具审批' : '回答问题'
    if (current && current.turnId === turnId && current.id === card?.id) return
    clear()
    root.hidden = false
    root.setAttribute('aria-label', title)
    const header = div('wa-prompt-title', icon(approval ? ShieldCheck : MessageCircleQuestion, 17), el('strong','',title))
    root.append(header)
    if (!card || !card.id || (approval ? card.kind !== 'approval' || !card.options?.length
      : card.kind !== 'question' || !card.questions?.length)) {
      const note = div('wa-prompt-info', '暂未收到可操作的请求。可等待状态更新，或停止本轮任务。')
      note.setAttribute('role','status')
      root.append(note)
      return
    }
    const fields = el('fieldset','wa-prompt-fields')
    const body = div('wa-prompt-body')
    const actions = div('wa-prompt-actions')
    const status = div('wa-prompt-info')
    status.setAttribute('role','status')
    const slot: Card = {turnId, id:card.id, fields, locked:false}
    current = slot
    fields.disabled = suspended
    async function submit(response:PromptResponse) {
      if (signal.aborted || slot !== current || slot.locked || suspended) return
      slot.locked = fields.disabled = true
      status.textContent = '正在提交…'
      status.classList.remove('error')
      try {
        await respond({promptId:slot.id, ...response}, turnId)
        if (signal.aborted || slot !== current) return
        status.textContent = '已提交，等待' + name + '继续…'
      } catch (error) {
        if (signal.aborted || slot !== current) return
        const code = (error as {status?:number}).status
        const uncertain = !code || code >= 500 || code === 408
        status.classList.add('error')
        status.textContent = uncertain ? '未确认提交结果，正在等待任务更新。不会重复提交。'
          : (error as Error).message
        // An expired card or a lost receipt must not authorize another attempt.
        if (!uncertain && code !== 409) {
          slot.locked = false
          fields.disabled = suspended
        }
      }
    }
    if (card.kind === 'approval') {
      if (card.toolName) header.append(el('small', '', card.toolName))
      if (card.personOnly) header.append(el('small', '', '仅本人确认'))
      approvalFields(card, body, actions, submit)
    } else questionFields(card.questions, body, actions, submit)
    fields.append(body, actions)
    root.append(fields, status)
    root.scrollTop = 0
  }
  signal.addEventListener('abort', clear, {once:true})
  return {root, clear, show, suspend}
}
