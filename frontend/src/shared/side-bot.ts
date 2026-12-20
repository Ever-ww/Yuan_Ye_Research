import { type IconNode, Boxes, Brain, Cpu, Plug, Unplug } from 'lucide'
import { harnessName, picker, type Harness } from './agent-picker'
import { openCreationForm } from './bot-creation'
import type { BotStatus } from './orca'
import { icon, tool } from './bot-tools'

type BotHarness = Harness & { model?: string, effort?: string }
type Selection = { agent?: string, model?: string, effort?: string }
export type BotCatalog = BotStatus & {
  agent?: string, model?: string, effort?: string,
  purpose?: string, pendingDisconnect?: boolean,
  models: Harness['models'], agents?: BotHarness[],
}

type Request = <T>(path: string, signal: AbortSignal, body?: object) => Promise<T>

export function sideBot(
  name: string, workspace: string, description: string, avatar: IconNode, request: Request,
) {
  const key = 'yy.' + workspace.toLowerCase() + '.live.v1'
  const changes = new EventTarget()
  let live = true
  try { live = localStorage.getItem(key) !== 'false' } catch { /* Use the in-memory preference. */ }

  function streaming() { return live }
  function plug(signal: AbortSignal) {
    const button = tool('流式输出', Plug)
    button.className = 'yn-plug'
    function render() {
      const label = live ? '关闭流式输出' : '开启流式输出'
      button.setAttribute('aria-pressed', String(live))
      button.setAttribute('aria-label', label)
      button.title = label + '（下一条消息生效）'
      button.replaceChildren(icon(live ? Plug : Unplug))
    }
    button.onclick = () => {
      live = !live
      try { localStorage.setItem(key, String(live)) } catch { /* Storage is optional. */ }
      changes.dispatchEvent(new Event('stream'))
    }
    changes.addEventListener('stream', render, { signal })
    render()
    return button
  }

  let pending: Promise<BotCatalog> | undefined
  function watchBot(signal: AbortSignal, apply: (bot: BotCatalog) => void) {
    changes.addEventListener('catalog', event => apply((event as CustomEvent<BotCatalog>).detail), { signal })
  }

  // The chat and settings may open at the same time. Share only the in-flight check.
  function detectBot() {
    pending ??= request<BotCatalog>('/catalog', AbortSignal.timeout(15000))
      .then(bot => {
        if (!Array.isArray(bot?.models) || (bot.state === 'ready' && !bot.agent)) throw Error()
        return bot
      })
      .catch((): BotCatalog => ({ state: 'unavailable', hint: '无法检测' + name + '，请检查 ' + workspace + ' 服务后重试。', models: [] }))
      .then(bot => {
        changes.dispatchEvent(new CustomEvent('catalog', { detail: bot }))
        return bot
      })
      .finally(() => { pending = undefined })
    return pending
  }

  async function createBot(root: HTMLElement, parent: AbortSignal, catalog: BotCatalog) {
    await openCreationForm(root, parent, {
      name, workspace, description, icon: avatar,
      identity: catalog.purpose || '', check: detectBot,
      request: (path, signal, body) => request(path, signal, body ?? {}),
      manualLabel: '在 Orca 手动创建',
      async manual() {
        window.open('http://127.0.0.1:6768/web-index.html', '_blank', 'noopener,noreferrer')
        return false
      },
    })
    if (!parent.aborted) await detectBot()
  }

  function selectionControls(update: () => void) {
    const harness = picker('Harness', Boxes)
    const model = picker('模型', Cpu)
    const effort = picker('思考强度', Brain)
    const root = document.createElement('div')
    root.className = 'yn-picks'
    root.setAttribute('role', 'group')
    root.setAttribute('aria-label', name + '对话配置')
    root.append(harness.node, model.node, effort.node)
    let agents: BotHarness[] = []
    let defaults: BotCatalog | undefined
    let picked: Selection | undefined
    const current = () => agents.find(a => a.id === harness.input.value)
    const values = () => ({
      agent: harness.input.value, model: model.input.value || undefined, effort: effort.input.value || undefined,
    })

    function levels(saved?: string) {
      const agent = current()
      const rows = [...(agent?.models.find(m => m.id === model.input.value)?.efforts ?? [])]
      const initial = agent?.model === model.input.value ? agent.effort : undefined
      const available = rows.length > 0
      if (initial && !rows.some(row => row.id === initial)) rows.unshift({ id: initial, label: initial })
      effort.fill(rows, saved ?? initial, initial || (rows.length ? '默认' : '不适用'))
      effort.input.options[0].hidden = !!initial
      effort.input.disabled = !available
      if (!available) effort.input.title = '当前模型没有提供可选的思考强度'
    }
    function models(saved?: Selection) {
      const agent = current()
      const rows = [...(agent?.models ?? [])]
      if (agent?.model && !rows.some(row => row.id === agent.model))
        rows.unshift({ id: agent.model, label: agent.model, efforts: [] })
      model.fill(rows, saved?.model ?? agent?.model, agent ? '默认模型' : '模型')
      model.input.options[0].hidden = !!agent?.model
      model.input.disabled = !rows.length
      if (agent && !rows.length) model.input.title = 'Orca 暂未提供模型列表，将使用此 Harness 的默认模型'
      levels(saved?.effort)
    }
    function load() {
      const id = picked?.agent || defaults?.agent
      harness.fill(agents.map(a => ({ id: a.id, label: harnessName(a.id) })), id)
      harness.input.options[0].disabled = true
      models(picked)
      if ((picked?.model && picked.model !== model.input.value) ||
          (picked?.effort && picked.effort !== effort.input.value)) {
        // Don't silently route the next message elsewhere if a saved option disappeared.
        harness.input.value = ''
        harness.render()
        models()
      }
      harness.input.disabled = !agents.length
      if (agents.length === 1) harness.input.title = 'Orca 当前仅有一个可用的 Harness'
    }
    for (const field of [harness, model, effort]) {
      field.input.onchange = () => {
        field.render()
        if (field === harness) models()
        if (field === model) levels()
        picked = values()
        update()
      }
    }
    return {
      root, ready: () => !!current(),
      show(bot: BotCatalog) {
        defaults = bot
        agents = bot.agents?.length ? bot.agents : [{ id: bot.agent!, models: bot.models }]
        agents = agents.map(a => a.id === bot.agent ? { ...a, model: bot.model, effort: bot.effort } : a)
        load()
      },
      reset(selection?: Selection) {
        picked = selection
        if (defaults) load()
      },
      restore({ agent, model, effort }: Selection) {
        if (!agent || picked) return
        picked = { agent, model, effort }
        if (defaults) load()
      },
      selection(): Selection | undefined {
        const selected = values()
        if (selected.agent !== defaults?.agent) return selected
        if (selected.model !== defaults.model || selected.effort !== defaults.effort)
          return { model: selected.model, effort: selected.effort }
      },
    }
  }
  return { watchBot, detectBot, createBot, selectionControls, streaming, plug }
}
