import type { PluginPanel } from '../../plugins/contract'
import type { Group, Host } from './index'
import type { progressStore } from './progress'
import { element, button, pluginIcon } from './card'

interface Menu {
  host:Host
  progress:ReturnType<typeof progressStore>
  groups:()=>Group[]
  play:(item:Group, mode:'resume'|'replay'|'new')=>void
  automatic:(enabled:boolean)=>void
  clearPractice:()=>void
  reset:()=>void
}

export function settingsPanel({host,progress,groups,play,automatic,clearPractice,reset}:Menu):PluginPanel {
  return {mount(container) {
    const root = element('section','','yt-menu')
    container.append(root)
    const head = element('header')
    const label = element('label','首次使用时自动引导')
    const toggle = element('input')
    toggle.type = 'checkbox'
    toggle.role = 'switch'
    toggle.checked = !progress.disabled()
    toggle.onchange = ()=>{ automatic(toggle.checked); render() }
    label.append(toggle)
    head.append(label,element('p','进度保存在当前浏览器。关闭自动引导后，仍可在这里选择教程。'))
    const content = element('div')
    const foot = element('footer')
    const message = element('p')
    message.role = 'status'
    function render() {
      const entries = groups()
      content.replaceChildren()
      for (const group of entries) {
        const plugin = group.plugin
        if (plugin && group.key !== plugin.id) continue
        const wrap = element('div','','yt-entry')
        const row = element('div','','yt-row')
        const item = progress.get(group.key)
        const canResume = item && (item.state==='paused'||item.state==='active')
        const name = group.key==='workflow'?'体验完整科研流程':group.title
        const title = element('div')
        const sub = item?.state==='done'?'已完成':item?.state==='skipped'?'已跳过':canResume?'进行中':'未开始'
        title.append(element('strong',name),element('small',sub+' · '+group.steps.length+' 步'))
        if (plugin) row.append(pluginIcon(plugin))
        row.append(title)
        if (progress.newSteps(group.key,group.steps).length) row.append(button('仅看新增',()=>play(group,'new')))
        if (canResume) row.append(button('继续',()=>play(group,'resume')))
        row.append(button(item?'重新体验':'开始',()=>play(group,'replay')))
        wrap.append(row)
        const advanced = entries.filter(g=>plugin && g.plugin===plugin && g!==group)
        if (advanced.length) {
          const list = element('details')
          list.append(element('summary','进阶指南 · '+advanced.length))
          for (const topic of advanced) {
            const record = progress.get(topic.key)
            const resume = record?.state === 'paused' || record?.state === 'active'
            const child = button(topic.title,()=>play(topic,resume?'resume':'replay'))
            child.append(element('span',record?.state==='done'?'已完成  ›':resume?'继续  ›':'›'))
            list.append(child)
          }
          wrap.append(list)
        }
        content.append(wrap)
      }
    }
    const clear = button('清理示例数据',()=>{
      clearPractice()
      render()
      for (const plugin of host.enabled()) {
        const panel = host.panel(plugin.id)
        if (panel) plugin.guide?.clearDemo?.(panel)
      }
      message.textContent = '已关闭本页示例。真实项目、笔记和已下载的文件均保留。'
    })
    const resetButton = button('重置全部进度',()=>{
      message.textContent = '将清除当前浏览器的引导进度并恢复自动引导。'
      foot.replaceChildren(button('取消',()=>{actions();message.textContent=''}),button('确认重置',()=>{
        reset()
        toggle.checked = true
        message.textContent = '已重置。关闭设置后重新开始。'
        render()
        actions()
      }))
    })
    function actions() { foot.replaceChildren(clear,resetButton) }
    render()
    actions()
    root.append(head,content,foot,message)
    return ()=>root.remove()
  }}
}
