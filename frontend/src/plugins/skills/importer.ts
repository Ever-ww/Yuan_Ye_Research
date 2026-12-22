import { Check, FolderUp, GitBranch, ShieldAlert } from 'lucide'
import { api, type Installed, type Skill, originOf, repoLink, versionOf } from './api'
import { box, btn, el, errorLabel, icon, input, modal } from './ui'
import { risk } from './cards'
import { reviewButton, skillRisk } from '../../shared/skill-review'
import { skillRights } from '../../shared/skill-rights'
import './bulk.css'

type Candidate = {path:string; name:string}
type Batch = {token:string; items:Candidate[]}
type FileResult = {text:string; size:number; binary:boolean}
type Update = {update:boolean; token:string; path:string}
type Source = {skill?:Skill; repo?:string; current?:Installed; check?:boolean; group?:boolean; all?:boolean}
type Reviews = {items:Installed[]; errors:{path:string; detail:string}[]}
type Row = Candidate & {
  toggle:HTMLInputElement; button:HTMLButtonElement; badge:HTMLElement; node:HTMLElement
  item?:Installed; failure?:unknown
}

export function filesOf(item: Pick<Installed, 'files'|'text'>, load:(file:string)=>Promise<FileResult>) {
  const source = el('pre','sk-raw',item.text)
  source.tabIndex = 0
  const selection = el('select','sk-field')
  selection.setAttribute('aria-label','查看配套文件')
  for (const name of item.files) selection.add(new Option(name,name))
  selection.value = 'SKILL.md'
  const view = box('sk-files',selection,source)
  const issue = box('sk-row sk-warning')
  let rev = 0
  async function read(name:string) {
    const index = ++rev
    issue.remove()
    selection.value = name
    if (name === 'SKILL.md') { source.textContent = item.text; return }
    source.textContent = '正在读取文件…'
    try {
      const file = await load(name)
      if (index === rev) source.textContent = file.binary ? '二进制或超出预览范围 · '+file.size+' 字节' : file.text
    } catch (error) {
      if (index !== rev) return
      selection.value = 'SKILL.md'
      source.textContent = item.text
      issue.replaceChildren(errorLabel(error),btn('重试',()=>read(name)))
      source.before(issue)
    }
  }
  selection.onchange = () => read(selection.value)
  return view
}

// Only the active preview and checked rows need network access. A single queue
// avoids duplicate requests when a user changes the selection during preflight.
export function reviewBatch(batch:Batch, target:string|undefined, selectedPaths:boolean|readonly string[], signal:AbortSignal,
                            detail:HTMLElement, render:(item:Installed,key:object)=>void,
                            changed:(message:string, ready:boolean)=>void,
                            load:(paths:string[])=>Promise<Reviews>) {
  const list = box('sk-candidates')
  const rows:Row[] = []
  const warnings = el('details','sk-pick-warnings sk-warning')
  const issues = box('sk-row sk-pick-issues')
  issues.setAttribute('role','alert')
  let active:Row, reading = false
  const select = btn('全选',()=>chooseAll(true),undefined,'plain blue')
  const clear = btn('取消全选',()=>chooseAll(false),undefined,'plain')
  const selected = () => rows.filter(row=>row.toggle.checked)
  function chooseAll(on:boolean) {
    for (const row of rows) if (!row.node.hidden) row.toggle.checked = on && !row.toggle.disabled
    void prepare()
  }
  function show(row:Row) {
    active?.button.classList.remove('active')
    active = row
    row.button.classList.add('active')
    if (row.item) render(row.item,{token:batch.token,path:row.path})
    else if (row.failure) detail.replaceChildren(errorLabel(row.failure),
      btn('重试',()=>{row.failure = undefined; show(row); return prepare()}))
    else detail.textContent = '正在读取技能指令…'
  }
  function mark(row:Row) {
    const item = row.item
    row.toggle.disabled = !!item?.installed
    if (item?.installed) row.toggle.checked = false
    row.badge.textContent = row.failure ? '预览失败' : item?.installed ? '已下载' : item?.warnings?.length ? '有提示' : ''
    row.badge.classList.toggle('sk-warning',!!row.failure || !!item?.warnings?.length && !item.installed)
  }
  function update() {
    const picks = selected()
    const failed = picks.filter(row=>row.failure)
    const done = picks.filter(row=>row.item)
    const waiting = picks.length - done.length - failed.length
    const installed = rows.filter(row=>row.item?.installed).length
    select.disabled = !rows.some(row=>!row.node.hidden && !row.toggle.checked && !row.toggle.disabled)
    clear.disabled = !picks.some(row=>!row.node.hidden)
    issues.replaceChildren()
    if (failed.length) {
      issues.append(el('span','sk-grow',failed.length+' 项预览失败，请查看后重试或跳过。'),
        btn('查看失败项',()=>{
          search.value = ''
          filter()
          show(failed[0])
          failed[0].button.focus()
        },undefined,'plain blue'),
        btn('重试失败项',()=>{
          for (const row of failed) row.failure = undefined
          show(failed[0])
          return prepare()
        }),btn('跳过失败项',()=>{ for (const row of failed) row.toggle.checked = false; update() }))
    }
    const risks = done.filter(row=>row.item?.warnings?.length)
    warnings.hidden = !risks.length || (risks.length === 1 && risks[0] === active)
    if (!warnings.hidden) {
      const counts = new Map<string,number>()
      for (const row of risks) for (const warning of row.item!.warnings) counts.set(warning,(counts.get(warning)||0)+1)
      warnings.replaceChildren(el('summary','',risks.length+' 项有风险提示，查看详情'),
        ...[...counts].map(([msg,count])=>el('div','',count+' 项 · '+msg)))
    }
    const progress = waiting ? '预览中 '+(picks.length-waiting)+' / '+picks.length : '已选 '+picks.length+' 项'
    changed(progress+(installed ? ' · 已下载 '+installed+' 项' : '')+' · 仅下载，不启用或执行',
      !reading && !!picks.length && done.length === picks.length)
  }
  async function prepare() {
    if (reading) { update(); return }
    reading = true
    while (!signal.aborted) {
      const pending = (row:Row)=>!row.item && !row.failure
      const next = selected().filter(row=>row !== active && pending(row))
      if (pending(active)) next.unshift(active)
      if (!next.length) break
      const group = next.slice(0,20)
      const paths = group.map(row=>row.path)
      update()
      try {
        const result = await load(paths)
        if (signal.aborted) return
        for (const row of group) {
          row.item = result.items.find(item=>item.path === row.path)
          if (!row.item) row.failure = Error(result.errors.find(e=>e.path === row.path)?.detail || '无法核对技能版本。')
          mark(row)
        }
        if (group.includes(active)) show(active)
      } catch (e) {
        // A quota/network failure affects the whole source. Do not keep sending requests.
        for (const row of rows) if ((row === active || row.toggle.checked) && pending(row)) {
          row.failure = e
          mark(row)
        }
        const failure = group.find(row=>row.failure)
        if (failure) show(failure)
        break
      }
    }
    reading = false
    update()
  }
  for (const entry of batch.items) {
    const toggle = input('选择 '+entry.name,'','checkbox')
    const button = btn(entry.name || entry.path,()=>{ show(row); return prepare() },undefined,'plain')
    const badge = el('span','sk-pick-badge')
    const row:Row = {...entry,toggle,button,badge,node:box('sk-row sk-pick-row',toggle,button)}
    toggle.checked = entry.path === target ||
      (typeof selectedPaths==='boolean' ? selectedPaths : selectedPaths.includes(entry.path))
    toggle.onchange = () => { if (toggle.checked) show(row); void prepare() }
    button.title = entry.path
    button.append(badge,el('small','',entry.path))
    list.append(row.node)
    rows.push(row)
  }
  const targetRow = rows.find(row=>row.path === target)
  const controls = box('sk-row sk-pick-controls',el('strong','',rows.length+' 项技能'),select,clear)
  const search = input('按名称或路径查找','','search')
  const empty = el('div','sk-muted','没有匹配的技能。')
  empty.hidden = true
  list.append(empty)
  if (rows.length > 8) controls.append(search)
  search.oninput = filter
  function filter() {
    const q = search.value.trim().toLowerCase()
    for (const row of rows) row.node.hidden = !(row.name+' '+row.path).toLowerCase().includes(q)
    empty.hidden = rows.some(row=>!row.node.hidden)
    select.textContent = q ? '全选匹配项' : '全选'
    clear.textContent = q ? '取消选择匹配项' : '取消全选'
    update()
  }
  const info = el('p','sk-muted',target && !targetRow ? '原路径已变化，请手动选择技能。' :
    skillRisk)
  const content = [controls,info,warnings,issues,box('sk-batch sk-pick',list,detail)]
  return {content,selected,mark,update,start() {
    show(targetRow ?? rows[0])
    active.button.scrollIntoView({block:'nearest'})
    return prepare()
  }}
}

export function importer(host:HTMLElement, changed:()=>void, options:Source = {}) {
  const {skill, current, check} = options
  const {d,body,foot,error,close,signal} = modal(host, current ? check ? '检查更新' : '本地技能' : '导入技能')
  const note = el('span','sk-grow sk-muted')
  const cancel = btn('关闭',close)
  let reviews:ReturnType<typeof reviewBatch>
  const install = btn('确认下载',save,undefined,'primary')
  const status = el('div','sk-muted')
  const detail = box('sk-preview')
  let token = '', saving = false, completed = 0
  install.hidden = true
  foot.append(note,cancel,install)
  function abort() {
    if (token) void api('library/cancel',{token}).catch(()=>{})
    if (completed || saving) changed()
  }
  signal.addEventListener('abort',abort,{once:true})
  function render(item:Installed, key:object) {
    const source = el('small','sk-muted', [item.origin, item.branch, item.commit?.slice(0,10),
      item.files.length+' 个文件'].filter(Boolean).join(' · '))
    const warnings = [...(item.warnings||[]), skill && risk(skill)].filter(Boolean)
    const read = (file:string)=>api<FileResult>('library/file',{...key,file},signal)
    const review = reviewButton(item,d,read)
    const files = filesOf(item,read)
    if (!current || check) {
      review.dataset.guide = 'skills-review'
      files.dataset.guide = 'skills-files'
      files.querySelector('select')!.dataset.guide = 'skills-file-picker'
    }
    // Older previews omit license data. Never override a current review or
    // unknown result with a more permissive catalog entry.
    const rights = !item.license && !item.licenseStatus && !item.licensePath && skill &&
      (!item.commit || item.commit === skill.commit) ? skill : item
    detail.replaceChildren(box('sk-row',el('strong','sk-grow',item.name),review),source,
      skillRights(rights,item.origin || (skill && repoLink(skill.repo))))
    if (warnings.length) detail.append(box('sk-warning',icon(ShieldAlert),warnings.join(' · ')))
    detail.append(files)
  }
  if (current && !check) {
    body.append(detail)
    note.textContent = '本地版本 '+current.version.slice(0,10)
    render(current,versionOf(current))
    return
  }
  function show(batch:Batch, target?:string, group = false) {
    token = batch.token
    if (signal.aborted) return abort()
    if (!batch.items.length) throw Error('没有找到可安装的 SKILL.md。')
    if (!target && !group && batch.items.length === 1) target = batch.items[0].path
    reviews = reviewBatch(batch,group ? undefined : target,group && !!options.all,signal,detail,render,
      (message,ready)=>{ note.textContent = message; install.disabled = !ready },
      async paths=>paths.length > 1
        ? api<Reviews>('library/previews',{token:batch.token,paths},signal)
        : {items:[await api<Installed>('library/preview',{token:batch.token,path:paths[0]},signal)],errors:[]})
    body.replaceChildren(...reviews.content)
    note.setAttribute('role','status')
    install.hidden = false
    void reviews.start()
  }
  async function save() {
    if (saving || install.disabled) return
    const rows = reviews.selected()
    if (!rows.length || rows.some(row=>!row.item)) return
    saving = install.disabled = true
    cancel.textContent = '停止下载'
    error.textContent = ''
    body.inert = true
    let done = 0
    try {
      for (const row of rows) {
        if (signal.aborted) return
        const item = row.item!
        note.textContent = '下载中 '+(done+1)+' / '+rows.length+' · '+item.name
        await api('library/install',{token,path:row.path,version:item.version},signal)
        completed++
        item.installed = true
        reviews.mark(row)
        done++
      }
      note.textContent = '已保存 '+completed+' 项，不会自动启用'
      install.hidden = true
      body.replaceChildren(box('sk-empty',icon(Check,28),'已保存到共享技能库。可在「已下载」中为各 Bot 或 Orca 工作区启用。'))
    } catch (e) {
      error.replaceChildren('已完成 '+completed+' 项，'+rows[done].name+' 下载失败。',errorLabel(e))
      reviews.update()
    } finally {
      saving = false
      body.inert = false
      cancel.textContent = '关闭'
    }
  }
  const initialUrl = skill ? repoLink(skill.repo) : options.repo ? repoLink(options.repo) : current ? repoLink(originOf(current)) : ''
  const initialBranch = skill?.branch === 'HEAD' ? '' : skill?.branch || ''
  const url = input('https://github.com/作者/仓库', initialUrl)
  const ref = input('分支或版本',initialBranch)
  const github = box('sk-row sk-github',url,ref,btn('读取',()=>read(),GitBranch))
  const file = input('选择 SKILL.md 或 ZIP','','file')
  file.accept = '.md,.zip'
  file.hidden = true
  const drop = btn('拖入 SKILL.md 或 ZIP，也可点击选择',()=>file.click(),FolderUp,'sk-drop')
  drop.ondragover = e => { e.preventDefault(); drop.classList.add('active') }
  drop.ondragleave = () => drop.classList.remove('active')
  drop.ondrop = e => {
    e.preventDefault(); drop.classList.remove('active')
    const first = e.dataTransfer?.files[0]
    if (first && !body.inert) void read(first)
  }
  file.onchange = ()=>{ if (file.files?.[0]) void read(file.files[0]); file.value='' }
  body.append(github,drop,file,status)
  async function read(upload?:File) {
    if (body.inert) return
    error.textContent = ''
    body.inert = true
    status.textContent = '正在读取目录…'
    try {
      if (check && current && !upload) {
        const result = await api<Update>('library/check',versionOf(current),signal)
        token = result.token
        if (!result.update) {
          status.textContent = '技能内容已是最新。'
          return
        }
        show({token: result.token,items:[{name:current.name,path:result.path}]},result.path)
      } else {
        const form = new FormData()
        if (upload) form.set('file',upload)
        // Pin the preview to the catalog revision, unless the user requested a different source.
        const useCatalog = !upload && url.value.trim() === initialUrl && ref.value.trim() === initialBranch
        const commit = useCatalog && skill?.commit && /^[0-9a-f]{40}$/.test(skill.commit) ? skill.commit : undefined
        const batch = upload ? await api<Batch>('library/upload',form,signal) :
          await api<Batch>('library/github',{url:url.value.trim(),branch:ref.value.trim(),commit,
            catalogId:commit ? skill?.id : undefined},signal)
        show(batch,useCatalog ? skill?.path : undefined,useCatalog && !!options.group)
      }
    } catch (e) {
      status.textContent = ''
      error.replaceChildren(errorLabel(e))
    } finally { body.inert = false }
  }
  if (check) { drop.hidden = github.hidden = true; body.append(btn('重新检测',()=>read())) }
  if (url.value) void read()
  else url.focus()
  d.onkeydown = e => { if (e.key === 'Enter' && [url,ref].includes(e.target as HTMLInputElement)) void read() }
}
