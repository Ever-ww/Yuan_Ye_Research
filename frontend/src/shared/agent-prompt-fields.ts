import { Check, X, createElement, type IconNode } from 'lucide'

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
  const node = document.createElement(tag)
  node.className = cls
  node.textContent = text
  return node
}

export function div(cls: string, ...children: (Node | string)[]) {
  const block = el('div', cls)
  block.append(...children)
  return block
}

export function icon(shape: IconNode, size: number) {
  return createElement(shape, { width: size, height: size, 'stroke-width': 1.7, 'aria-hidden': 'true' })
}

function button(label: string, click: () => void, cls = '') {
  const control = el('button', cls, label)
  control.type = 'button'
  control.title = label
  control.setAttribute('aria-label', label)
  control.onclick = click
  return control
}

type Choice = {
  id: string
  label: string
  description?: string
  preview?: string
  intent?: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'
}
type Question = {
  id: string
  question: string
  header?: string
  multiSelect: boolean
  options: Choice[]
  freeText?: boolean
  placeholder?: string
  initialValue?: string
  allowEmpty?: boolean
  skippable?: boolean
}
type Approval = {
  kind: 'approval'
  title: string
  toolName?: string
  description?: string
  detail?: string
  decisionReason?: string
  blockedPath?: string
  personOnly?: boolean
  declineFeedback?: boolean
  options: Choice[]
}
export type AgentPrompt = {id:string} & (Approval | {kind:'question'; questions:Question[]})
type Answer = {questionId:string; optionIds:string[]; other?:string}
export type PromptResponse = {optionId:string; feedback?:string} | {answers:Answer[]}
type Submit = (payload: PromptResponse) => void

// Provider strings may contain commands, Markdown, URLs and snippets. Display as text only.
function describe(choice: Choice, target: HTMLElement) {
  if (choice.description) target.append(el('small', '', choice.description))
  if (choice.preview) target.append(el('pre', '', choice.preview))
}

function questionField(q:Question, index:number, count:number) {
  const group = el('fieldset', 'wa-question')
  const name = crypto.randomUUID()
  const title = el('legend', '', q.question)
  const meta = [count > 1 ? (index+1) + ' / ' + count : '', q.header,
    q.multiSelect ? '可多选' : '', q.skippable ? '选填' : ''].filter(Boolean)
  if (meta.length) title.prepend(el('small', '', meta.join(' · ')))
  group.append(title)
  function option(label: string, choice?:Choice) {
    const control = el('input')
    control.type = q.multiSelect ? 'checkbox' : 'radio'
    control.name = name
    control.setAttribute('aria-label', label)
    const row = el('label','wa-pick')
    const text = el('span', '', label)
    if (choice) describe(choice, text)
    row.append(control,text)
    group.append(row)
    return control
  }
  const choices = q.options.map(c => ({id:c.id, field:option(c.label,c)}))
  const other = q.freeText && choices.length ? option('其他') : undefined
  const text = el('textarea')
  if (q.freeText) {
    text.rows = choices.length ? 1 : 2
    text.placeholder = q.placeholder || '输入回答…'
    text.setAttribute('aria-label', q.question)
    text.value = q.initialValue ?? ''
    text.oninput = () => { if (other) other.checked = true }
    if (other) {
      other.checked = !!text.value
      other.onchange = () => { if (other.checked) text.focus() }
    }
    group.append(text)
  }
  function read(): Answer | undefined {
    const optionIds = choices.filter(c=>c.field.checked).map(c=>c.id)
    const answer:Answer = {questionId:q.id, optionIds}
    if (q.freeText && (!other || other.checked)) {
      if (text.value.trim() || q.allowEmpty) answer.other = text.value
      else if (other?.checked) return
    }
    if (!q.skippable && !optionIds.length && answer.other === undefined) return
    return answer
  }
  return {group, read}
}

export function questionFields(questions:Question[], body:HTMLElement, actions:HTMLElement, submit:Submit) {
  const rows = questions.map((q,index)=>questionField(q,index,questions.length))
  const read = () => {
    const answers:Answer[] = []
    for (const row of rows) {
      const answer = row.read()
      if (!answer) return
      answers.push(answer)
    }
    if (answers.some(a=>a.optionIds.length || a.other !== undefined)) return answers
  }
  const send = button('提交回答', () => {
    const answers = read()
    if (answers) submit({answers})
  }, 'primary')
  body.append(...rows.map(row=>row.group))
  actions.append(send)
  body.oninput = body.onchange = () => { send.disabled = !read() }
  send.disabled = !read()
}

export function approvalFields(card:Approval, body:HTMLElement, actions:HTMLElement, submit:Submit) {
  body.append(el('strong', '', card.title))
  for (const line of new Set([card.description, card.decisionReason, card.blockedPath, card.detail])) {
    if (line && line !== card.title) body.append(el(line === card.detail || line === card.blockedPath ? 'pre' : 'p', '', line))
  }
  const reason = el('textarea')
  if (card.declineFeedback) {
    reason.rows = 1
    reason.placeholder = '拒绝原因（选填）'
    reason.setAttribute('aria-label', reason.placeholder)
    body.append(reason)
  }
  function choose(c:Choice) {
    const feedback = card.declineFeedback && c.intent === 'reject_once' ? reason.value.trim() : ''
    submit({optionId:c.id, ...(feedback ? {feedback} : {})})
  }
  const buttons = card.options.map(c => {
    if (c.description || c.preview) {
      const extra = div('wa-decision-info', el('b','',c.label))
      describe(c, extra)
      body.append(extra)
    }
    const once = c.intent === 'allow_once', decline = c.intent === 'reject_once'
    const action = button(c.label, () => {
      if (c.intent !== 'allow_always' && c.intent !== 'reject_always') return choose(c)
      const back = button('取消', () => {
        actions.replaceChildren(...buttons)
        action.focus()
      })
      const confirm = button('确认' + c.label, () => choose(c), 'primary')
      actions.replaceChildren(el('span','', '此决定也可能影响后续请求。'), back, confirm)
      back.focus()
    }, once ? 'primary' : 'outline')
    if (once || decline) action.prepend(icon(once ? Check : X, 14))
    return action
  })
  actions.append(...buttons)
}
