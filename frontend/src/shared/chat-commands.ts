import type { ChatCommand } from './agent-composer'

export const noteReadCommand: ChatCommand = { name: 'yy-note-read', description: '查阅 Note 相关笔记并标注出处' }

export const commonCommands: ChatCommand[] = [
  { name: 'new', description: '新建对话，保留原对话记录' },
  { name: 'clear', description: '开启空白上下文，保留原对话记录' },
  { name: 'model', description: '切换模型' },
  { name: 'effort', description: '调整思考强度' },
  { name: 'harness', description: '切换智能体' },
]

export function slash(text: string) {
  const match = /^\/([\p{L}\p{N}_.:-]+)(?:\s+([\s\S]*))?$/u.exec(text.trim())
  return match && { name: match[1].toLowerCase(), argument: match[2]?.trim() || '' }
}

export function sessionAction(name: string) {
  return ['compact', 'plan', 'default'].includes(name)
}

export function chooseOption(root: HTMLElement, name: string, argument: string) {
  const index = ['harness', 'model', 'effort'].indexOf(name)
  if (index < 0) return false
  const field = root.querySelectorAll('select')[index]
  if (!field || field.disabled || field.options.length < 2) throw Error('当前对话暂时没有可切换的选项。')
  if (argument) {
    const match = Array.from(field.options).find(option =>
      [option.value, option.text].some(item => item.toLowerCase() === argument.toLowerCase()))
    if (!match) throw Error('选项不可用，请在输入框下方选择。')
    field.value = match.value
    field.dispatchEvent(new Event('change', { bubbles: true }))
  } else if (field.getClientRects().length) {
    field.focus()
    try { field.showPicker() } catch { /* The focused select remains keyboard accessible. */ }
  } else {
    const compact = root.querySelector('button')
    if (!compact || compact.disabled) throw Error('当前配置不可用。')
    compact.click()
  }
  return true
}

export function commandResult(name: string) {
  return name === 'compact' ? '对话上下文已压缩。' : name === 'plan' ? '已切换到计划模式。' : '已恢复默认执行模式。'
}
