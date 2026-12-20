import { skillRisk } from './skill-review'
import './orca-skills.css'

type Target = { id:string; provider:'agents'|'claude'; name:string; folder:string; available:boolean }
type Item = { name:string; origin:string; version:string; bindings?:string[]; warnings?:string[]; builtin?:boolean; retired?:boolean }
type Result<T> = { items:T[]; warning?:string; readers?:Item[]; readerFile?:string }

function make<K extends keyof HTMLElementTagNameMap>(tag:K, text='') {
  const node = document.createElement(tag)
  if (node instanceof HTMLButtonElement) node.type = 'button'
  node.textContent = text
  return node
}

async function request<T>(suffix:string, signal:AbortSignal, body?:object):Promise<T> {
  const response = await fetch('/api/skills/library'+suffix, {signal, cache:'no-store', redirect:'error',
    method:body?'POST':'GET', headers:body?{'X-YY-Action':'1','Content-Type':'application/json'}:{},
    body:body?JSON.stringify(body):undefined})
  const result = await response.json().catch(()=>null)
  if (!response.ok || !result) throw Error(typeof result?.detail==='string'?result.detail:'请先启动或更新 Skills 服务，再重新检测。')
  return result
}

// Both the Agent settings panel and the library use the same public API.
export function mountOrcaSkills(host:HTMLElement, signal:AbortSignal, focus?:Item, changed?:()=>void) {
  const panel = make('div')
  panel.className = 'yy-orca-skills'
  const controls = make('div'), select = make('select'), refresh = make('button','重新检测')
  select.setAttribute('aria-label','Orca 工作区与技能目录')
  controls.append(select,refresh)
  const hint = make('p','下载后默认关闭。启用后，同一目录下的其他客户端也可能读取技能，文件可能进入 Git。Orca 原有技能保持不变。')
  const location = make('p'), status = make('p'), search = make('input'), list = make('section')
  status.setAttribute('role','status')
  search.type = 'search'
  search.placeholder = '搜索已下载的技能或来源'
  search.setAttribute('aria-label',search.placeholder)
  search.hidden = !!focus
  panel.append(hint,controls,location,status,search,list)
  host.replaceChildren(panel)

  let targets:Target[] = [], items:Item[] = [], saving = false, readerFile = ''
  function showError(e:unknown) {
    if (!signal.aborted) status.textContent = e instanceof Error ? e.message : '读取失败，请重新检测。'
  }
  function lock(busy:boolean) {
    saving = refresh.disabled = search.disabled = busy
    select.disabled = busy || !targets.length
  }
  function render() {
    const target = targets.find(t=>t.id===select.value)
    const path = target ? target.folder + (target.provider==='agents'? '/.agents/skills/':'/.claude/skills/') : ''
    location.textContent = target ? '位置 · '+path+'　'+(target.available?'新开对话后可用原生命令 '+(target.provider==='agents'?'$':'/')+'技能名 调用。':'工作区离线，仅可关闭。') : ''
    const q = search.value.trim().toLowerCase()
    const visible = items.filter(i=>focus ? i.name===focus.name && i.version===focus.version :
      [i.name,i.origin,i.version].join(' ').toLowerCase().includes(q))
    list.replaceChildren()
    if (!visible.length) list.append(make('p',focus?'此版本已不在技能库中。':q?'没有找到匹配的技能。':'还没有下载技能。请先在 Skills 广场下载。'))
    for (const item of visible) {
      const row = make('div'), label = make('label'), info = make('span'), toggle = make('input')
      info.append(make('strong',item.name), make('small',(item.origin || '本地上传')+
        (item.retired?' · 旧版，仅可关闭':item.builtin?' · 按需检索笔记并标注出处':' · '+item.version.slice(0,10))))
      const active = !!target && !!item.bindings?.includes(target.id)
      toggle.type = 'checkbox'
      toggle.checked = active
      toggle.disabled = saving || ((!target?.available || !!item.retired) && !active)
      toggle.setAttribute('aria-label','为 Orca 启用 '+item.name)
      label.append(info,toggle)
      row.append(label)
      if (item.builtin && !item.retired && readerFile && !active) {
        const copy = make('button','复制单次查阅指令')
        copy.className = 'yy-reader-copy'
        copy.title = '适用于没有工作区的本机对话。指令包含技能文件路径，读取的内容可能发送给所选模型。'
        copy.onclick = async () => {
          try {
            await navigator.clipboard.writeText('请先用原生工具读取本机技能文件「'+readerFile+'」，本轮按 yy-note-read 只读查阅相关 Note 笔记并给出出处。我的问题是 ')
            status.textContent = '已复制指令和技能路径。粘贴到本机 Orca 对话，补充问题后发送。读到的片段可能发送给模型。'
          } catch { status.textContent = '无法复制，请检查浏览器剪贴板权限。' }
        }
        row.append(copy)
      }
      list.append(row)
      toggle.onchange = ()=>{
        toggle.checked = active
        if (!target || saving) return
        list.querySelector('aside')?.remove()
        const prompt = make('aside'), cancel = make('button','取消')
        const submit = make('button',active?'确认关闭':'确认启用')
        prompt.append(make('strong',(active?'移除 YY 创建的副本 · ':'将技能写入 · ')+path+item.name))
        if (!active && item.builtin) prompt.append(make('p','只复制技能说明，不复制笔记。Agent 按需查阅 Note，读到的片段可能发送给所选模型。工具权限由 Orca 管理。'))
        else if (!active) prompt.append(make('p',[skillRisk,...(item.warnings||[])].join(' ')))
        else prompt.append(make('p','保留共享库原件。已修改的副本不会被删除，已开始的任务可能仍在使用该技能。'))
        prompt.append(cancel,submit)
        row.append(prompt)
        prompt.scrollIntoView({block:'nearest'})
        cancel.onclick = ()=>{prompt.remove(); toggle.focus()}
        submit.onclick = async ()=>{
          if (saving) return
          lock(true)
          cancel.disabled = submit.disabled = true
          list.querySelectorAll('input').forEach(input=>{input.disabled=true})
          status.textContent = active?'正在核对副本…':'正在重新验证本机工作区…'
          try {
            await request('/orca',signal,{target:target.id,name:item.name,version:item.version,enabled:!active})
            item.bindings = active ? item.bindings?.filter(id=>id!==target.id) : [...(item.bindings||[]),target.id]
            updateChoices(target.id)
            status.textContent = item.name + (active?' 已关闭。':' 已启用。请在该工作区新开对话。')
            changed?.()
          } catch(e) { showError(e) }
          finally { lock(false); render() }
        }
      }
    }
  }
  function updateChoices(previous:string) {
    select.replaceChildren(new Option('选择工作区与技能目录',''))
    for (const t of targets) {
      const count = items.filter(item=>item.bindings?.includes(t.id)).length
      select.add(new Option(t.name+' · '+(t.provider==='agents'?'Codex 等':'Claude')+(count?' · '+count+' 项':'')+(t.available?'':' · 离线'),t.id))
    }
    if (targets.some(t=>t.id===previous)) select.value = previous
  }
  async function load() {
    if (saving) return
    const previous = select.value
    targets = []
    lock(true)
    list.replaceChildren()
    location.textContent = ''
    status.textContent = '正在读取本机技能库…'
    select.replaceChildren(new Option('检测 Orca 工作区…',''))
    try {
      const check = request<Result<Target>>('/orca',signal).catch((e):Result<Target>=>({items:[],warning:e.message}))
      const library = await request<Result<Item>>('',signal)
      items = library.items
      status.textContent = '正在检测本机 Orca 工作区…'
      render()
      const result = await check
      if (signal.aborted) return
      targets = result.items
      readerFile = result.readerFile || ''
      if (!focus && result.readers?.length) items = [
        ...result.readers.map(item=>({...item,builtin:true})), ...items,
      ]
      updateChoices(previous)
      status.textContent = [library.warning,result.warning,!targets.length && '暂无可用工作区。请先在 Orca 中打开本地项目，论文项目请在 Write 中选择。'].filter(Boolean).join(' ')
      lock(false)
      render()
    } catch(e) { lock(false); showError(e) }
  }
  select.onchange = search.oninput = render
  refresh.onclick = load
  void load()
}
