import { Boxes, Brain, ChevronDown, Cpu, SlidersHorizontal } from 'lucide'
import { button, div, el, get, icon, set } from './ui'
import { harnessName, picker, type Harness } from '../../shared/agent-picker'
import { openWriterMenu, type MenuItem } from './writer-menu'

export type { Harness }
export type Writer = { id: string; name: string; agent: string; model: string; effort?: string }
type Selection = { agent: string; model?: string; effort?: string }

export function writerOptions(projectId: string, update: () => void) {
  const key = 'writer-options.' + projectId
  const harness = picker('Harness', Boxes)
  const model = picker('模型', Cpu)
  const effort = picker('思考强度', Brain)
  const compact = button('选择写作配置', SlidersHorizontal, undefined, false, 'wa-config')
  const summary = el('span')
  compact.append(summary, icon(ChevronDown, 14))
  compact.setAttribute('aria-haspopup', 'menu')
  compact.setAttribute('aria-expanded', 'false')
  const root = div('wa-options', harness.node, model.node, effort.node, compact)
  root.setAttribute('role', 'group')
  root.setAttribute('aria-label', '小编写作配置')
  let bot: Writer | undefined
  let agents: Harness[] = []
  const current = () => agents.find(a => a.id === harness.input.value)
  const levels = () => current()?.models.find(m => m.id === model.input.value)?.efforts ?? []
  function selection(): Selection {
    return {
      agent: harness.input.value,
      model: model.input.value || undefined,
      effort: effort.input.value || undefined,
    }
  }
  function catalog(agent?: Harness) {
    const own = bot?.agent === agent?.id ? bot : undefined
    const preferred = own && own.model !== 'default' ? own.model : ''
    const choices = [...(agent?.models ?? [])]
    if (preferred && !choices.some(m => m.id === preferred))
      choices.unshift({ id: preferred, label: preferred, efforts: [] })
    return { choices, preferred, own }
  }
  function models(saved?: Selection) {
    const agent = current()
    const { choices, preferred, own } = catalog(agent)
    model.fill(choices, saved ? saved.model : preferred, agent ? '会话模型' : '模型')
    const value = saved ? saved.effort : own?.effort
    effort.fill(levels(), value, '思考强度')
  }
  function describe() {
    const labels = [harness, model, effort].map(field => field.input.selectedOptions[0]?.text)
    summary.textContent = model.input.value ? labels[1] : current() ? labels[0] : '写作配置'
    const description = current() ? [labels[0], labels[1], effort.input.value && labels[2]].filter(Boolean).join(' · ') : ''
    compact.title = description || '选择写作配置'
    compact.setAttribute('aria-label', ['选择写作配置', description].filter(Boolean).join('，'))
  }
  function save() {
    describe()
    if (bot) set(key, { botId: bot.id, ...selection() })
    update()
  }
  // Browsing the cascade never changes the draft controls or persists a partial path.
  function entries(): MenuItem[] {
    const active = selection()
    const choose = (agent: string, model?: string, effort?: string) => () => {
      harness.input.value = agent
      harness.render()
      models({ agent, model, effort })
      save()
    }
    return agents.map(agent => {
      const id = agent.id
      const row = { label: harnessName(id), checked: active.agent === id }
      const { choices } = catalog(agent)
      if (!choices.length) return { ...row, choose: choose(id) }
      const items: MenuItem[] = [{ label: '会话模型', checked: row.checked && !active.model, choose: choose(id) }]
      for (const m of choices) {
        const checked = row.checked && active.model === m.id
        if (!m.efforts.length) items.push({ label: m.label, checked, choose: choose(id, m.id) })
        else items.push({
          label: m.label, checked,
          items: [{ label: '沿用会话', checked: checked && !active.effort, choose: choose(id, m.id) },
            ...m.efforts.map(e => ({
              label: e.label, checked: checked && active.effort === e.id, choose: choose(id, m.id, e.id),
            }))],
        })
      }
      return { ...row, items }
    })
  }
  compact.onclick = () => {
    const menu = root.querySelector('.wa-cascade')
    if (menu) menu.remove()
    else openWriterMenu(compact, entries())
  }
  function load(target: Writer | undefined, options: Harness[]) {
    bot = target
    agents = [...options]
    if (bot && !agents.some(a => a.id === bot!.agent)) agents.unshift({ id: bot.agent, models: [] })
    const pref = get<(Selection & { botId: string }) | null>(key, null)
    const saved = pref && pref.botId === bot?.id ? pref : undefined
    harness.fill(agents.map(a => ({id: a.id, label: harnessName(a.id)})), saved?.agent || bot?.agent)
    harness.input.options[0].disabled = true
    models(saved)
    if (saved && ((saved.model && saved.model !== model.input.value) ||
        (saved.effort && saved.effort !== effort.input.value))) {
      // A provider disappearing must not silently redirect an existing project.
      harness.input.value = ''
      harness.render()
      models()
    }
    describe()
  }
  function lock(disabled: boolean) {
    compact.disabled = harness.input.disabled = disabled || !bot
    if (compact.disabled) root.querySelector('.wa-cascade')?.remove()
    model.input.disabled = disabled || !current() || model.input.options.length < 2
    effort.input.disabled = disabled || !levels().length
    if (!levels().length && bot) effort.input.title = '当前模型没有提供可选的思考强度'
  }
  for (const field of [harness, model, effort]) {
    field.input.onchange = () => {
      field.render()
      if (field === harness) models()
      if (field === model) effort.fill(levels(), effort.input.value)
      save()
    }
  }
  return { root, load, lock, selection, ready: () => !!current() }
}
