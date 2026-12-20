import { Check, Copy, Languages, X } from 'lucide'
import { openPluginSettings } from '../contract'
import { botDestination } from '../../shared/orca'
import type { ProviderEntry } from '../../shared/translation'
import { listProviders, translateSelection } from './translation-api'
import { button, div, el, get, icon, popover, select, set } from './ui'

// No selected passage or translation is persisted. Consent is limited to the
// current project tab and the exact recipient/configuration approved by its user.
const approvals = new WeakMap<HTMLElement,Map<string,string>>()
type Choice = {id: string; model: string}
const label = (p: ProviderEntry) => p.name + (p.configured || p.needsProbe ? '' : ' · 未配置')

export function translate(root: HTMLElement, text: string, rect: DOMRect) {
  const pop = popover(root,rect,'ww-translate')
  const life = new AbortController()
  const { signal } = life
  const owner = root.closest<HTMLElement>('.ww-project') ?? root
  const approved = approvals.get(owner) ?? new Map<string,string>()
  approvals.set(owner,approved)
  const engine = select('翻译引擎',[]), model = select('翻译模型',[])
  const output = el('p','','正在读取翻译服务…')
  output.setAttribute('role','status')
  output.dir = 'auto'
  const copy = button('复制译文',Copy, async () => {
    await navigator.clipboard.writeText(output.textContent || '')
    copy.replaceChildren(icon(Check))
  })
  const close = button('关闭翻译',X,() => pop.remove())
  const action = button('允许并翻译')
  const head = div('ww-row',icon(Languages),el('strong','ww-grow','英译中'),copy,close)
  pop.append(head,engine,model,output,action)
  let list: ProviderEntry[] = []
  let active: AbortController | undefined
  pop.addEventListener('dismiss',() => {
    life.abort()
    active?.abort()
    pop.replaceChildren()
  },{once:true})
  copy.hidden = action.hidden = model.hidden = engine.hidden = true

  function offer(title:string, fn:()=>void) {
    action.textContent = title
    action.title = title
    action.setAttribute('aria-label',title)
    action.className = 'primary'
    action.onclick = fn
    action.hidden = false
  }
  function refresh(change: 'init'|'provider'|'model') {
    active?.abort()
    if (signal.aborted || !pop.isConnected) return
    action.hidden = copy.hidden = true
    copy.replaceChildren(icon(Copy))
    const provider = list[engine.selectedIndex]
    if (!provider) return
    const orca = provider.id === 'orca'
    model.hidden = provider.kind === 'engine' || orca || !provider.models.length
    if (orca && provider.needsProbe) {
      const controller = active = new AbortController()
      output.textContent = '正在检测小译…'
      void listProviders(controller.signal, true).then(items => {
        if (controller.signal.aborted || !pop.isConnected) return
        const current = items.find(p => p.id === 'orca')
        if (!current || current.needsProbe) throw new Error('无法确认小译配置，请重新检测。')
        list[engine.selectedIndex] = current
        engine.selectedOptions[0].text = label(current)
        refresh(change)
      }).catch(error => {
        if (controller.signal.aborted) return
        output.textContent = error.message
        offer('重新检测', () => refresh(change))
      })
      return
    }
    if (change !== 'model') {
      model.replaceChildren(...provider.models.map(name => new Option(name,name)))
      const previous = get<Choice | null>('translation',null)
      if (previous?.id === provider.id && provider.models.includes(previous.model)) model.value = previous.model
    }
    const name = orca ? provider.models[0] || 'default' : model.value
    if (change !== 'init') set('translation',{id:provider.id,model:name})
    if (!provider.configured || (orca && !['builtin','native'].includes(provider.botMode || ''))) {
      output.textContent = provider.botHint || '此服务尚未配置，请先在 Read 设置中完成配置。'
      offer('打开 Read 设置', () => { openPluginSettings(root,'read',provider.id); pop.remove() })
      return
    }
    const key = JSON.stringify([provider.revision,provider.botMode,provider.agent,name])
    if ((orca || !provider.local) && approved.get(provider.id) !== key) {
      const target = orca ? (provider.botMode === 'native' ? 'Orca 原生 Bot「小译」' :
        'YY 内置小译（首次使用会创建本机文件夹工作区）') + '，' + botDestination(provider, '小译') :
        [provider.name,name].filter(Boolean).join(' · ')
      output.textContent = '本项目标签内的翻译选段将发给 ' + target + '，服务可能计费。' +
        (orca ? 'Orca 会保留聊天记录。' : '') + '关闭本标签后授权失效。'
      offer('允许并翻译',() => {
        if (!pop.getClientRects().length || document.hidden) return
        approved.set(provider.id,key)
        refresh('model')
      })
      return
    }
    const controller = active = new AbortController()
    output.textContent = '正在翻译…'
    void translateSelection(provider, name, text, controller.signal).then(result => {
      if (controller.signal.aborted || !pop.isConnected) return
      output.textContent = result
      copy.hidden = false
    }).catch(error => {
      if (controller.signal.aborted) return
      output.textContent = error.message
      offer('重试', () => { void load() })
    })
  }

  async function load() {
    active?.abort()
    action.hidden = engine.hidden = model.hidden = true
    output.textContent = '正在读取翻译服务…'
    if (!text.trim() || Array.from(text).length > 5000) {
      output.textContent = '请选择 1 到 5000 个字符。'
      return
    }
    try {
      list = await listProviders(signal)
      if (signal.aborted) return
      if (!list.length) throw Error('未找到翻译服务。')
      list.sort((a,b)=>Number(b.configured)-Number(a.configured))
      const saved = get<Choice|null>('translation',null)
      const preferred = list.find(p=>p.id === saved?.id) ?? list.find(p=>p.local && p.configured)
        ?? list.find(p=>p.configured || p.needsProbe) ?? list[0]
      engine.replaceChildren(...list.map(p=>new Option(label(p),p.id)))
      engine.value = preferred.id
      engine.hidden = false
      refresh('init')
    } catch(error) {
      if (signal.aborted) return
      output.textContent = (error as Error).message
      offer('重新检测',() => { void load() })
    }
  }
  engine.onchange = () => refresh('provider')
  model.onchange = () => refresh('model')
  void load()
}
