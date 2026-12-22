import { ArrowDownToLine, ChevronRight, Search } from 'lucide'
import { api, type Member, type Skill } from './api'
import { previewSkill } from './preview'
import { box, btn, el, icon, input } from './ui'

/** Keep the local manifest cheap to browse. Only fetch a member when it is expanded. */
export function memberList(info:Skill, entries:Member[], signal:AbortSignal, download:(item:Skill)=>void,
                           offlinePreview?: (member:Member)=>HTMLElement) {
  const search = input('在技能包内搜索名称或路径','','search')
  search.maxLength = 512
  const count = el('span','sk-muted')
  const rows = box('sk-members')
  const empty = box('sk-empty','没有匹配的技能。')
  const view = box('sk-collection',box('sk-row sk-member-filter',box('sk-row sk-search',icon(Search),search),count),rows,empty)
  const items = entries.map(member=>{
    const item = el('section','sk-member')
    const preview = box('sk-member-preview')
    preview.hidden = true
    const heading = btn(member.name,()=>toggle(),ChevronRight,'plain sk-member-name')
    heading.setAttribute('aria-expanded','false')
    const get = btn('下载',()=>download({...info,...member}),ArrowDownToLine)
    get.setAttribute('aria-label','下载 '+member.name)
    const label = box('sk-grow',heading,el('div','sk-muted',member.path))
    item.append(box('sk-row sk-member-row',label,el('span','sk-category',member.category),get),preview)
    function toggle() {
      preview.hidden = !preview.hidden
      heading.setAttribute('aria-expanded',String(!preview.hidden))
      if (!preview.hidden && !preview.childElementCount) {
        if (offlinePreview) preview.append(offlinePreview(member))
        else void previewSkill(preview,{id:member.id,commit:info.commit},signal)
      }
    }
    rows.append(item)
    return {item,id:member.id,key:[member.name,member.path,member.category,member.description].join(' ').toLowerCase()}
  })
  function filter(term:string, matches?:Set<string>) {
    let visible = 0
    for (const {key,id,item} of items) {
      item.hidden = !key.includes(term) && !matches?.has(id)
      if (!item.hidden) visible++
    }
    count.textContent = (term ? visible+' / ' : '')+items.length+' 项技能'
    empty.hidden = visible > 0
  }
  // Immediate literal filtering still works offline. Expand terms against
  // the same local index as the plaza, without contacting GitHub.
  let timer=0, lookup:AbortController|undefined
  function cancel() {
    clearTimeout(timer)
    lookup?.abort()
    rows.removeAttribute('aria-busy')
  }
  signal.addEventListener('abort',cancel,{once:true})
  search.oninput = () => {
    cancel()
    const q = search.value.trim().toLowerCase()
    filter(q)
    if (!q || offlinePreview) return
    empty.hidden = true
    rows.setAttribute('aria-busy','true')
    timer = window.setTimeout(async ()=>{
      const request = lookup = new AbortController()
      try {
        const path = 'catalog/'+encodeURIComponent(info.id)+'/members?'+new URLSearchParams({q})
        const result = await api<{commit:string; matches:string[]}>(path,undefined,request.signal)
        if (!request.signal.aborted && result.commit===info.commit) filter(q,new Set(result.matches))
      } catch {
        // Keep literal matches when the local service is unavailable.
      } finally {
        if (!request.signal.aborted) {
          rows.removeAttribute('aria-busy')
          empty.hidden = items.some(({item})=>!item.hidden)
        }
      }
    },150)
  }
  filter('')
  return view
}
