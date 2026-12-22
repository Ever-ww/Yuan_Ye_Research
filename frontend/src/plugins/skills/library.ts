import { ArrowUpCircle, FileText, FolderOpen, Import, Trash2 } from 'lucide'
import { api, type Installed, type Library, originOf, repoLink, versionOf } from './api'
import { box, btn, el, input, modal, message } from './ui'
import { importer } from './importer'
import { repoAnchor } from './cards'
import { skillRisk } from '../../shared/skill-review'
import { mountOrcaSkills } from '../../shared/orca-skills'
import { pickWrite } from './write-binding'

export function bindingControls(item:Installed, project:()=>void, orca:()=>void,
                                change:(consumer:string, bot:string, checked:boolean, toggle:HTMLInputElement)=>void) {
  const bindings = box('sk-row sk-bindings')
  for (const [consumer,bot] of Object.entries({note:'小记',translate:'小译',explain:'小释',finder:'小技'})) {
    const toggle = input('为'+bot+'启用 '+item.name,'','checkbox')
    toggle.checked = !!item.bindings?.includes(consumer) || (consumer==='note' && item.noteEnabled)
    toggle.onchange = () => {
      const on = toggle.checked
      toggle.checked = !on
      change(consumer,bot,on,toggle)
    }
    const label = el('label','sk-row')
    label.append(toggle,bot)
    bindings.append(label)
  }
  const pick = btn('小编 · 项目',project)
  pick.dataset.guide = 'skills-project'
  bindings.dataset.guide = 'skills-bots'
  bindings.append(pick,btn('Orca',orca))
  return bindings
}

export function localList(root:HTMLElement, lib:Library & {warning?:string}, query:string, changed:()=>void,
                          expanded = new Set<string>()) {
  const list = box('sk-installed')
  const path = btn('复制技能库位置',async()=>{await navigator.clipboard.writeText(lib.directory);path.title='已复制'},FolderOpen,'plain',true)
  const workspace = btn('Orca 工作区',()=>orca())
  workspace.dataset.guide = 'skills-orca'
  const upload = btn('导入技能',()=>importer(root,changed),Import)
  upload.dataset.guide = 'skills-local-import'
  list.append(box('sk-row sk-muted',path,el('span','sk-grow',lib.directory),workspace,upload))
  if (lib.items.length) list.append(el('p','sk-muted','新下载的技能默认关闭。按 Bot、Write 项目或 Orca 工作区分别启用。'+skillRisk))
  if (lib.warning) list.append(el('p','sk-warning',lib.warning))
  const items = lib.items.filter(i=>[i.name,i.origin,i.path].join(' ').toLowerCase().includes(query.toLowerCase()))
  if (!items.length) list.append(box('sk-empty',query?'没有匹配的本地技能。':'还没有下载技能。可从「发现」下载，或导入 GitHub 仓库和本地文件。'))
  const packages = new Map<string,Installed[]>()
  for (const item of items) {
    const repo = originOf(item).toLowerCase()
    const key = repoLink(repo) ? repo : item.version
    if (!packages.has(key)) packages.set(key,[])
    packages.get(key)!.push(item)
  }
  for (const [key,group] of packages) {
    if (group.length === 1) { list.append(row(group[0])); continue }
    const pack = el('details','sk-installed-pack')
    const summary = el('summary')
    const size = new Set(group.map(i=>i.path)).size
    summary.append(el('strong','',originOf(group[0])),el('span','sk-muted',size+' 项技能'))
    pack.append(summary)
    function populate() {
      if (pack.open && !summary.nextElementSibling) pack.append(...group.map(row))
    }
    pack.open = !!query || expanded.has(key)
    populate()
    pack.ontoggle = () => {
      if (!query && pack.isConnected) {
        if (pack.open) expanded.add(key)
        else expanded.delete(key)
      }
      populate()
    }
    list.append(pack)
  }
  function orca(item?:Installed) {
    const {body,foot,close,signal} = modal(root,'Orca 工作区'+(item?' · '+item.name:''))
    let dirty = false
    mountOrcaSkills(body,signal,item,()=>{dirty=true})
    signal.addEventListener('abort',()=>{ if (dirty) changed() },{once:true})
    foot.append(btn('完成',close))
  }
  function row(i:Installed) {
    const repo = originOf(i)
    const key = versionOf(i)
    const details = () => importer(root,changed,{current:i})
    const title = box('sk-row',btn(i.name,details,undefined,'sk-name'),el('code','sk-badge',i.version.slice(0,10)))
    const usage = (i.consumers||[]).join('、')
    const content = box('sk-grow',title,repoLink(repo) ? repoAnchor(repo) : el('span','sk-muted',i.origin||'本地上传'))
    if (usage) content.append(el('div','sk-muted','使用方 · '+usage))
    if (i.warnings?.length) content.append(el('small','sk-warning',i.warnings.join(' · ')))
    const bindings = bindingControls(i,()=>pickWrite(root,i,changed),()=>orca(i),
      (consumer,bot,on)=>{
        const scope = consumer==='translate' ? '小译仅将技能说明作为翻译参考，合计最多 4,000 字，不运行技能脚本。'
          : bot+' 可在其 Orca 权限内使用技能，内容可能发送给模型。'
        confirmItem(i,'为'+bot+(on?'启用':'关闭'),on ? scope+skillRisk : '关闭后，YY 不再向新任务提供这项技能。已有上下文不受影响。',
          ()=>api('library/binding',{...key,consumer,enabled:on}))
      })
    content.append(bindings)
    const actions = box('sk-row sk-actions',btn('查看',details,FileText))
    if (repoLink(repo)) actions.append(btn('检查更新',()=>importer(root,changed,{current:i,check:true}),ArrowUpCircle))
    const removal = usage ? [
      '请先解除使用关系。当前关联 '+usage+'。',
      i.bindings?.length && '在此关闭对应 Bot 或 Orca 工作区开关。',
      i.consumers?.some(name=>name.startsWith('Write · ')) && '在 Write 技能库中移除关联的项目副本。',
    ].filter(Boolean).join('') : '删除共享库中的这个版本。此操作无法撤销。'
    actions.append(btn('删除 '+i.name,()=>confirmItem(i,'删除',removal,
      ()=>api('library/remove',key),!!usage),Trash2,'plain danger',true))
    return box('sk-row sk-installed-item',content,actions)
  }
  function confirmItem(item:Installed,action:string,description:string,run:()=>Promise<unknown>,blocked=false) {
    const {body,foot,error,close} = modal(root,action+' · '+item.name)
    body.append(el('p','',description),el('p','sk-warning',item.warnings?.join(' · ')||''))
    const submit = btn(action,async()=>{
      submit.disabled = true
      try { await run(); close(); changed() } catch(e) { error.textContent = message(e); submit.disabled = false }
    },undefined,'primary')
    foot.append(btn('取消',close))
    if (!blocked) foot.append(submit)
  }
  return list
}
