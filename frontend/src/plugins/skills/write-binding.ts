import { skillRisk } from '../../shared/skill-review'
import { type Installed, versionOf } from './api'
import { box, btn, choice, el, message, modal, notify } from './ui'

type Project = { id:string; name:string; kind:'folder'|'project'; deleted:boolean; recoveryPending?:boolean }
type Binding = { name:string; version:string; enabled:boolean; instructionBytes?:number; text:string }

// Project selection stays with Write. No paths or project copies are managed here.
async function write<T>(path:string, signal?:AbortSignal, data?:object):Promise<T> {
  const response = await fetch('/api/write/projects'+path, {
    signal, cache:'no-store', redirect:'error', method:data?'POST':'GET',
    headers:data?{'Content-Type':'application/json','X-YY-Action':'1'}:undefined,
    body:data?JSON.stringify(data):undefined,
  })
  const result = await response.json().catch(()=>null)
  if (!response.ok || !result) throw Error(typeof result?.detail === 'string'
    ? result.detail : '无法连接 Write，请在插件管理中启动 Write 后重试。')
  return result
}

export async function pickWrite(root:HTMLElement, i:Installed, changed:()=>void) {
  const {d, body, foot, error, signal, close} = modal(root,'小编 · '+i.name)
  const projects = choice('Write 项目',{'':'请选择论文项目'})
  projects.classList.add('sk-grow')
  projects.disabled = true
  const status = el('p','','正在读取 Write 项目…')
  status.setAttribute('role','status')
  body.append(el('p','sk-muted','版本 '+i.version.slice(0,10)+' · 仅影响所选项目的小编，其他项目保持不变。'),
    box('sk-row','Write 项目',projects),status,el('p','sk-warning',skillRisk))
  if (i.warnings?.length) body.append(el('p','sk-warning',i.warnings.join(' · ')))
  const submit = btn('确认启用',save,undefined,'primary')
  submit.disabled = true
  foot.append(btn('取消',close),submit)

  let revision = 0
  let pending: { path:string; data:object; label:string } | undefined
  projects.onchange = async () => {
    const tick = ++revision
    const id = projects.value
    pending = undefined
    submit.disabled = true
    submit.textContent = '确认启用'
    error.textContent = ''
    status.textContent = id?'正在读取项目技能…':''
    if (!id) return
    const path = '/'+encodeURIComponent(id)+'/skills'
    try {
      const items = await write<Binding[]>(path,signal)
      if (tick!==revision || !d.open) return
      const current = items.find(s=>s.name===i.name)
      if (current && current.version!==i.version) {
        status.textContent = '该项目已有另一版本 '+current.version.slice(0,10)+'。如需切换，请在 Write 对应项目的 Skills 中确认。'
        return
      }
      const active = items.filter(s=>s.enabled)
      const bytes = (item:Pick<Binding,'instructionBytes'|'text'>) =>
        item.instructionBytes ?? new TextEncoder().encode(item.text).length
      if (!current?.enabled && (active.length>=12 || active.reduce((n,s)=>n+bytes(s),bytes(i))>128*1024)) {
        status.textContent = '启用后将超出项目限制（12 项、说明合计 128 KiB）。请先在 Write 项目中停用部分技能。'
        return
      }
      const label = current?.enabled?'停用':'启用'
      status.textContent = current?.enabled
        ? '已启用。停用后保留该项目的副本，后续任务将不再提供此技能。'
        : '未启用。确认后，小编可在该项目中按照技能指令调用工具。'
      pending = current
        ? {path:path+'/manage',data:{...versionOf(i),action:current.enabled?'disable':'enable'},label}
        : {path:path+'/reuse',data:versionOf(i),label}
      submit.textContent = '确认'+label
      submit.disabled = false
    } catch (e) {
      if (tick===revision && d.open) { status.textContent=''; error.textContent=message(e) }
    }
  }

  async function save() {
    const selection = pending
    if (!selection) return
    pending = undefined
    submit.disabled = projects.disabled = true
    status.textContent = '正在保存…'
    try {
      await write(selection.path,undefined,selection.data)
    } catch (e) {
      projects.disabled = false
      projects.value = ''
      status.textContent = '请重新选择项目，核对当前状态。'
      error.textContent = message(e)
      return
    }
    close()
    changed()
    notify(root,projects.selectedOptions[0].text+' 已'+selection.label+' '+i.name)
  }
  try {
    const entries = await write<Project[]>('',signal)
    if (!d.open) return
    for (const p of entries) if (p.kind==='project' && !p.deleted && !p.recoveryPending)
      projects.add(new Option(p.name+' · '+p.id.slice(0,8),p.id))
    projects.disabled = projects.length===1
    status.textContent = projects.disabled?'暂无可用的论文项目，请先在 Write 中创建或恢复项目。':''
  } catch (e) {
    if (d.open) { status.textContent=''; error.textContent=message(e) }
  }
}
