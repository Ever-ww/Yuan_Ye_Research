import './bot-skills.css'

const names = {translate:'小译', explain:'小释', note:'小记', write:'小编', finder:'小技'}
type Bot = keyof typeof names
type Binding = {name:string; version:string; available:boolean}
type Project = {id:string; name:string; available:boolean; skills:Binding[]}
type Native = {
  state:'ready'|'paused'|'missing'|'conflict'|'unavailable'
  skills:string[]
  agentOnly:{name:string; loadedBy:('agents'|'claude')[]}[]
  conflicts:string[]
  unknown:string[]
}
type Report = Record<Bot,Native>

function node(style:string, text='') {
  const el = document.createElement('div')
  el.className = 'yy-bs-'+style
  el.textContent = text
  return el
}

async function query<T>(url:string, signal:AbortSignal):Promise<T> {
  const response = await fetch(url,{cache:'no-store',redirect:'error',
    signal:AbortSignal.any([signal,AbortSignal.timeout(23000)])})
  if (!response.ok) throw Error()
  return response.json()
}

// Read has two panels. Share one native scan within the current settings page.
const scans = new WeakMap<AbortSignal,{time:number; data:Promise<Report>}>()
function nativeSkills(signal:AbortSignal, manual:boolean) {
  const last = scans.get(signal)
  if (!manual && last && Date.now()-last.time<12000) return last.data
  const data = query<Report>('/api/skills/library/bot-skills',signal)
  scans.set(signal,{data,time:Date.now()})
  data.catch(()=>{ if (scans.get(signal)?.data===data) scans.delete(signal) })
  return data
}

function line(label:string, content:HTMLElement|string) {
  const row = node('row'), value = typeof content==='string' ? node('muted',content) : content
  row.append(node('label',label),value)
  return row
}

function chips(items:Binding[], empty='未启用') {
  if (!items.length) return node('muted',empty)
  const list = node('items')
  for (const {name,available,version} of items) {
    const item = node('item',name)
    if (version) item.title = name+' · 版本 '+version.slice(0,10)
    if (!available) item.append(node('problem','副本异常'))
    list.append(item)
  }
  return list
}

function nativeRows(bot:Bot, report:Native) {
  const label = bot==='write' ? 'Bot 自有' : 'Orca 自有'
  if (report.state!=='ready') {
    const status = {missing:'未创建原生 Bot',paused:'原生 Bot 已暂停',conflict:'同名 Bot 冲突',unavailable:'暂时无法读取'}
    return [line(label,status[report.state] || '暂时无法读取')]
  }
  // Note verifies its managed skills separately, including the diary schedule.
  const include = (name:string) => bot!=='note' || !['notediscovery-markdown','yy-agent-diary'].includes(name.toLowerCase())
  const skills = report.skills.filter(include).map(name=>({name,available:true,version:''}))
  const rows = []
  if (skills.length) rows.push(line(label,chips(skills)))
  for (const item of report.agentOnly) {
    if (!include(item.name)) continue
    const provider = item.loadedBy.map(p=>p==='agents'?'Codex 等':'Claude').join(' / ')
    rows.push(line(provider,node('item',item.name)))
  }
  for (const [reason, items] of [['未加载或冲突',report.conflicts],['加载状态未知',report.unknown]] as const) {
    const filtered = items.filter(include)
    if (filtered.length) rows.push(line(reason,node('problem',filtered.join('、'))))
  }
  if (!rows.length) return [line(label,bot==='note'?'无其他自有技能':'暂无')]
  if (bot==='write') rows.push(node('muted','Bot 自有技能不代表论文项目对话已加载。'))
  return rows
}

function projectRows(projects:Project[]) {
  if (!projects.length) return [line('论文项目','暂无论文项目')]
  const active = projects.filter(p=>!p.available || p.skills.length)
  if (!active.length) return [line('论文项目','所有项目均未启用')]
  const rows = [node('muted',active.length===projects.length ? '按论文项目启用' : '按论文项目启用 · 已隐藏未选择技能的项目')]
  const titles = new Set<string>(), duplicates = new Set<string>()
  for (const p of projects) {
    if (titles.has(p.name)) duplicates.add(p.name)
    titles.add(p.name)
  }
  for (const p of active) {
    const title = duplicates.has(p.name) ? p.name+' · '+p.id.slice(0,8) : p.name
    const value = chips(p.skills,'')
    if (!p.available) value.append(node('problem','项目技能待核对'))
    rows.push(line(title,value))
  }
  return rows
}

export function botSkillList(bot:Bot, panel:HTMLDetailsElement, signal:AbortSignal, builtin?:HTMLElement) {
  const host = document.createElement('div')
  host.className = 'yy-bot-skills'
  host.dataset.bot = bot
  host.setAttribute('role','group')
  host.setAttribute('aria-label',names[bot]+'已启用技能')
  const own = node('source'), shared = node('source')
  const label = bot==='write' ? '论文项目' : bot==='translate' ? '共享技能（仅参考）' : '共享技能'
  const nativeLabel = bot==='write' ? 'Bot 自有' : 'Orca 自有'
  host.append(node('heading','已启用技能'))
  if (builtin) host.append(builtin)
  if (bot!=='translate') host.append(line('YY 内置','yy-note-read · 按需只读 Note'))
  host.append(shared,own)
  let generation = 0
  function refresh(manual=true) {
    if (!panel.open || signal.aborted) return
    const id = ++generation
    const current = () => !signal.aborted && generation===id
    const pending = (target:HTMLElement,key:string) => {
      target.setAttribute('aria-busy','true')
      if (!target.childElementCount) target.append(line(key,'正在读取…'))
    }
    pending(shared,label)
    pending(own,nativeLabel)
    const bindings = bot==='write'
      ? query<{projects:Project[]}>('/api/write/skills/projects',signal).then(data=>projectRows(data.projects))
      : query<{items:Binding[]}>('/api/skills/library/bot-bindings?bot='+bot,signal).then(data=>[line(label,chips(data.items))])
    const show = (target:HTMLElement, next:Promise<HTMLElement[]>, error:HTMLElement) => {
      next.catch(()=>[error]).then(rows=>{
        if (!current()) return
        target.replaceChildren(...rows)
        target.removeAttribute('aria-busy')
      })
    }
    show(shared,bindings,line(label,bot==='write'?'请检查 Write 服务后重新检测':'请检查 Skills 服务后重新检测'))
    show(own,nativeSkills(signal,manual).then(data=>nativeRows(bot,data[bot])),
      line(nativeLabel,'暂时无法读取，请检查 Skills 和 Orca 服务'))
  }
  let visible = panel.open
  panel.addEventListener('toggle',()=>{
    if (visible === panel.open) return
    visible = panel.open
    if (visible) refresh(false)
  },{signal})
  if (panel.open) refresh(false)
  return {host,refresh}
}
