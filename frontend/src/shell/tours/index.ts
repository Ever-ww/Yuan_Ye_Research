import type { AvailablePlugin } from '../../plugins/contract'
import type { TourGuide, TourPractice, TourStep } from '../../shared/tour'
import { progressKey, progressStore } from './progress'
import { tourCard } from './card'
import { spotlight } from './spotlight'
import { workflow } from './workflow'
import { settingsPanel } from './settings'
import './tour.css'

export interface Host {
  enabled():AvailablePlugin[]
  current():AvailablePlugin | undefined
  panel(id:string):HTMLElement | undefined
  activate(id:string):void
}
export interface Group {
  key:string
  title:string
  steps:TourStep[]
  plugin?:AvailablePlugin
  trigger?:string
  practice?:TourGuide['practice']
}

const shown = (el: HTMLElement) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden'
const modal = () => [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].at(-1)
function findTarget(panel:HTMLElement, target?:TourStep['target']) {
  const dialog = modal()
  const practice = panel.querySelector<HTMLElement>(':scope > .yy-tour-practice')
  for (const id of typeof target === 'string' ? [target] : target ?? []) {
    const selector = '[data-guide="'+ CSS.escape(id) +'"]'
    const root = dialog ?? (id.startsWith('shell-') ? document : practice ?? panel)
    for (const el of root.querySelectorAll<HTMLElement>(selector)) if (shown(el)) return el
    // A plugin may portal a menu to the end of the body. Targets are namespaced.
    if (!dialog && root === panel) {
      for (const el of document.querySelectorAll<HTMLElement>(selector))
        if (!el.closest('.plugin-panel') && shown(el)) return el
    }
  }
  return null
}
function basics(plugin:AvailablePlugin):Group {
  return { key:plugin.id, title:plugin.name, plugin, steps:plugin.guide?.steps ?? [] }
}
function topics(plugin:AvailablePlugin):Group[] {
  return (plugin.guide?.topics || []).map(item=>({...item,key:plugin.id+'/'+item.id,plugin}))
}

export function createTours(host:Host) {
  const progress = progressStore()
  let started = false
  let moving = false
  let current: {group:Group; pause:()=>void; dismiss:()=>void; sync:()=>void} | undefined
  let pending = 0
  // Restoring the page after a lesson is not a fresh user action. Wait for
  // its existing topic controls to leave/reappear before offering more.
  const restored = new Set<HTMLElement>()
  const story:Group = {key:'workflow',title:'完整科研流程',steps:workflow}
  function intro():Group {
    const setup = host.enabled().find(p=>p.guide?.setup)
    const optional = setup?.guide?.setup
    const configured = setup && host.panel(setup.id)
    return {key:'global',title:'工作台入门',steps:[
      {id:'welcome', title:'欢迎使用 YY-Research',body:'从一篇论文开始，认识你的科研工作台。'},
      {id:'navigation',title:'从左侧切换工作区',body:'用 Read 阅读，记下的想法会进入 Note。写作时可以在 Write 查阅笔记、选用 Skills。切换工作区会保留已打开的页面。',target:'shell-nav',
        diagram:['阅读','记录','写作']},
      ...(optional && setup ? [configured && !configured.hidden ? optional :
        {id:optional.id,title:optional.title,body:'点击左侧 '+setup.name+'，查看本机服务状态并按提示连接。也可以稍后再配置，先继续了解工作台。',target:'shell-nav',next:'暂时跳过'}] : []),
      {id:'plugins',title:'只开启需要的插件',body:'这里可以启停插件、查看服务地址或重启后台。操作前先保存工作。点外部空白处关闭插件管理，继续引导。',target:'shell-plugins',advance:'click'},
      {id:'settings',title:'按需配置工作台',body:'在左下角打开设置，用顶部菜单选择工作区。随时选择「入门指南」继续学习或关闭自动引导。',target:'shell-settings',advance:'click'},
      {id:'choose',title:'想先试试什么？',body:'选择一个工作区开始练习，或用离线示例走一遍科研流程。'},
    ]}
  }
  function groups() {
    return [intro(), story, ...host.enabled().filter(p=>p.guide).flatMap(p=>[basics(p),...topics(p)])]
  }
  function open(group:Group, mode:'auto'|'resume'|'replay'|'new'='auto') {
    if (!group.steps.length || moving) return
    current?.pause()
    const {key,plugin} = group
    const saved = progress.get(key)
    const updates = mode === 'new' || (mode !== 'replay' && saved?.updates === true)
    const fresh = updates ? progress.newSteps(key,group.steps) : []
    const steps = fresh.length ? fresh : group.steps
    const resume = mode==='resume' || mode==='auto' && saved?.state==='active'
    let index = resume ? Math.max(0,steps.findIndex(s=>s.id===saved?.step)) : 0
    if (plugin) {
      if (!host.enabled().includes(plugin)) return
      moving = true
      try {host.activate(plugin.id)} finally { moving=false }
      if (!host.panel(plugin.id)) return
    }
    const panel = plugin ? host.panel(plugin.id)! :
      (host.current() && host.panel(host.current()!.id)) || document.body
    const seen = (finished:boolean) => finished ? group.steps.map(s=>s.id) : saved?.seen
    const factory = key === plugin?.id ? plugin.guide?.practice : group.practice
    const session = new AbortController()
    let practice: TourPractice | undefined
    let cleanup = () => {}
    function save(state:'active'|'done'|'skipped'|'paused') {
      progress.save(key,{state,step:steps[index]?.id,seen:seen(state==='done'),updates:updates && state!=='done'})
    }
    function dismiss() {
      current = undefined
      session.abort()
      cleanup()
      practice?.dispose()
      if (practice && plugin) {
        for (const topic of topics(plugin)) {
          const anchor = topic.trigger && findTarget(panel,topic.trigger)
          if (anchor) restored.add(anchor)
        }
      }
      document.dispatchEvent(new Event('yy:tour-end'))
    }
    function finish(state:'done'|'skipped'|'paused') {
      if (current?.group !== group) return
      save(state)
      dismiss()
    }
    function choose(id:string) {
      finish('done')
      const selected = host.enabled().find(p=>p.id===id)
      if (!selected?.guide) return host.activate(id)
      open(basics(selected),progress.get(id) ? 'replay' : 'auto')
    }
    function navigate(direction:number) {
      if (current?.group !== group) return
      index += direction
      if (index >= steps.length) return finish('done')
      display(direction)
    }
    function display(direction:number): void {
      cleanup()
      const base = steps[index]
      if (!factory) return present(direction)
      // Replays can activate a plugin whose JS is still loading. Keep the
      // pending tour cancellable, and never mount an example into its loader.
      const controller = new AbortController()
      const {signal} = controller
      cleanup = () => controller.abort()
      const pause = () => finish('paused')
      let started = false
      const shouldSkip = () => mode==='auto' && direction >= 0 && base.skip?.(panel)
      const cancelPending = (event:KeyboardEvent)=>{
        if (event.key==='Escape' && !modal()) {
          event.preventDefault()
          pause()
        }
      }
      document.addEventListener('keydown',cancelPending,{signal})
      async function prepare() {
        if (!factory || signal.aborted || started || panel.querySelector(':scope > .plugin-loading')) return
        if (panel.querySelector(':scope > .plugin-error')) return pause()
        started = true
        if (shouldSkip()) return navigate(1)
        try {
          if (!practice) {
            const created = await factory(panel,session.signal,pause)
            if (signal.aborted) return created.dispose()
            practice = created
          }
          await practice.show(base.id,signal)
        } catch {
          document.removeEventListener('keydown',cancelPending)
          if (!signal.aborted) present(direction,controller,true)
          return
        }
        document.removeEventListener('keydown',cancelPending)
        if (signal.aborted) return
        // The live service may have become ready while the example was loading.
        if (shouldSkip()) return navigate(1)
        present(direction,controller)
      }
      current = {group,pause,dismiss,sync:prepare}
      save('active')
      void prepare()
    }
    function present(direction:number, controller = new AbortController(), failed = false): void {
      const base = steps[index]
      const alternate = base.alternate?.when(panel)
      const step:TourStep = failed ? {
        id:base.id, title:'示例暂时无法打开', body:'可以重试，或跳过引导回到工作区。',
        action:{label:'重试',stay:true,run:()=>display(direction)},
      } : alternate ? {...base,...base.alternate} : base
      const skip = () => !factory && mode==='auto' && direction >= 0 && step.skip?.(panel)
      if (skip()) {
        if (++index < steps.length) return display(1)
        save('done')
        return dismiss()
      }
      save('active')
      const special = key==='global' && (step.id==='welcome'||step.id==='choose') ? step.id : undefined
      const scene = key === 'workflow' ? workflow.find(item=>item.id === step.id) : undefined
      const pause = () => finish('paused')
      const next = () => navigate(1)
      const card = tourCard({
        step,index,count:steps.length,name:scene?'科研流程':fresh.length?'新增功能':'入门引导',panel,
        scene,special,plugins:host.enabled(),next,previous:()=>navigate(-1),pause,
        skip:()=>{
          if (special==='welcome') progress.enable(false)
          finish('skipped')
        },
        pick:choose,workflow:()=>{finish('done');open(story,'replay')},
      })
      const {signal} = controller
      const light = spotlight(card,step.side)
      let presented = false
      const sync = () => {
        if (signal.aborted) return
        if (!failed && base.alternate?.when(panel) !== alternate) return display(direction)
        if (skip()) return next()
        const target = findTarget(panel,step.target)
        const dialog = modal()
        if (dialog && !target) {
          // Yield the top layer to a real editor/approval modal. Restore the
          // same step only when it closes. Never advance based on opening it.
          card.closest<HTMLElement>('.yy-tour-layer')?.remove()
          return
        }
        light.show(target,dialog || document.body)
        if (!presented && !window.getSelection()?.toString() && !document.activeElement?.matches('input, textarea, [contenteditable]')) {
          card.focus({preventScroll:true})
        }
        presented = true
      }
      cleanup = () => {controller.abort(); light.dispose()}
      current = {group,pause,dismiss,sync}
      if (step.advance) {
        const eventName = step.advance
        document.addEventListener(eventName,event=>{
          const el = event.target as Node
          const direct = eventName==='click'||eventName==='change'
          const target = light.target()
          if (direct ? !target?.dataset.guide || !target.contains(el) : !panel.contains(el)) return
          queueMicrotask(()=>{if(!signal.aborted) next()})
        },{capture:true,signal})
      }
      document.addEventListener('keydown',event=>{
        if (!card.isConnected) return
        if (event.key==='Escape') {
          event.preventDefault()
          event.stopImmediatePropagation()
          pause()
        } else if (event.key==='Tab' && (special || scene)) {
          const buttons = [...card.querySelectorAll<HTMLButtonElement>('button:enabled')]
          const first = buttons[0], last = buttons.at(-1)!
          if ((event.shiftKey && (event.target===first || event.target===card)) ||
              (!event.shiftKey && event.target===last)) {
            event.preventDefault()
            ;(event.shiftKey ? last : first).focus()
          }
        }
      },{capture:true,signal})
      sync()
    }
    display(1)
  }

  function offer(group:Group) {
    const record = progress.get(group.key)
    if (!record || record.state==='active') open(group)
    else if (progress.newSteps(group.key,group.steps).length && record.state==='done') open(group,'new')
  }
  let visiting = false
  function update() {
    pending = 0
    if (!started || moving) return
    if (current) return current.sync()
    if (progress.disabled()) return
    const plugin = host.current()
    if (!plugin || !host.enabled().includes(plugin)) return
    const panel = host.panel(plugin.id)
    if (!panel || panel.hidden || panel.querySelector(':scope > .plugin-loading:not([hidden]),:scope > .plugin-error:not([hidden])')) return
    const global = progress.get('global')
    if (!global || global.state==='active' ||
        (visiting && global.state==='done' && progress.newSteps('global',intro().steps).length)) {
      if (!modal()) {
        visiting = false
        offer(intro())
      }
      return
    }
    if (!plugin.guide) return
    if (visiting && !modal()) {
      visiting = false
      offer(basics(plugin))
      return
    }
    if (progress.get(plugin.id)?.state !== 'done') return
    for (const anchor of restored) if (!shown(anchor)) restored.delete(anchor)
    for (const group of topics(plugin)) {
      const anchor = group.trigger && findTarget(panel,group.trigger)
      if (!anchor || restored.has(anchor)) continue
      offer(group)
      if (current) break
    }
  }
  function schedule() { if (!pending) pending = requestAnimationFrame(update) }
  function visit() {
    restored.clear()
    if (moving) return
    visiting = true
    schedule()
  }
  function suspend(id:string) {
    if (id===host.current()?.id || current?.group.plugin?.id===id) current?.pause()
  }
  function start() {
    started = true
    const observer = new MutationObserver(changes=>{
      if (!current && progress.disabled()) return
      if (changes.some(change=>{
        if ((change.target as Element).closest?.('[data-tour-running]')) return false
        if (change.type==='attributes') return true
        return [...change.addedNodes,...change.removedNodes].some(n=>n instanceof Element && !n.hasAttribute('data-tour-running'))
      })) schedule()
    })
    observer.observe(document.body,{subtree:true,childList:true,attributes:true,
      attributeFilter:['open','hidden','data-guide','data-ready','aria-expanded','aria-pressed']})
    // Responsive rules can hide a target without mutating its DOM attributes.
    window.addEventListener('resize',()=>{ if (current) schedule() })
    document.addEventListener('yy:panel-mounted',schedule)
    window.addEventListener('storage',ev=>{
      if (ev.key!==progressKey && ev.key!==null) return
      const wasEnabled = !progress.disabled()
      progress.refresh()
      if (current && ((wasEnabled && progress.disabled()) || progress.get(current.group.key)?.state!=='active')) {
        current.dismiss()
      }
      schedule()
    })
    visit()
  }
  const settings = {id:'@guides',title:'入门指南',load:async()=>settingsPanel({
    progress,groups,host,
    automatic(enabled) {
      if (!enabled) current?.pause()
      progress.enable(enabled)
    },
    play(group,mode) {
      current?.pause()
      document.querySelector<HTMLDialogElement>('#yy-settings')?.close()
      visiting = false
      open(group,mode)
    },
    clearPractice() { if (current && (current.group.practice || current.group.plugin?.id === current.group.key)) current.pause() },
    reset() { current?.pause(); progress.reset(); visiting = true; schedule() },
  })}
  return {visit,suspend,start,settings}
}
