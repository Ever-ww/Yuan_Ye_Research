import {
  BookOpen, ChevronDown, ChevronRight, ChevronsLeft, Clock3, Ellipsis, FileArchive, FileCode2, FileText,
  Folder, FolderOpen, FolderPlus, Layers, LayoutGrid, List, PanelLeftOpen, Plus, Search,
  Star, Trash2, Upload, X, type IconNode,
} from 'lucide'
import {
  api, ask, button, div, el, field, form, get, icon, label, menu, notify, pathOf, request, run, select, set,
  type Entry, type Project,
} from './ui'
import './library.css'
import { skillManagerButton } from './skills'
import { recoveryDialog } from './recovery'

const names = new Map([['all', '全部项目'], ['recent', '最近编辑'], ['favorites', '已收藏'], ['trash', '回收站']])
const fileLabel = (entry: Entry) => entry.path.split('/').at(-1)!
const byName = (a: Project, b: Project) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true })

function displayTime(iso: string) {
  const time = new Date(iso)
  const now = new Date()
  const hhmm = time.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  if (time.toDateString() === now.toDateString()) return '今天 ' + hhmm
  now.setDate(now.getDate() - 1)
  if (time.toDateString() === now.toDateString()) return '昨天 ' + hhmm
  return time.toLocaleDateString('zh-CN') + ' ' + hhmm
}

function templateTree(files: Entry[]) {
  const root = div('wl-outline')
  const folders = new Map([['', root as HTMLElement]])
  for (const entry of files) {
    const parent = folders.get(entry.path.slice(0, Math.max(0, entry.path.lastIndexOf('/')))) ?? root
    const title = el('span', '', fileLabel(entry))
    title.title = entry.path
    if (entry.kind === 'folder') {
      const group = el('details'), heading = el('summary')
      group.open = true
      heading.append(icon(ChevronRight, 14), icon(Folder), title)
      group.append(heading)
      folders.set(entry.path, group)
      parent.append(group)
    } else parent.append(div('', icon(FileText), title))
  }
  return root
}

function importPane(imported: (project: Project) => Promise<void>, parent: () => string | null) {
  const pane = el('aside', 'wl-import')
  const input = el('input')
  input.type = 'file'
  input.hidden = true
  input.accept = '.zip,application/zip'
  input.setAttribute('aria-label', '选择 ZIP 模板')
  const close = () => { pane.hidden = true; pane.classList.remove('opened') }
  const reveal = () => { pane.hidden = false; pane.classList.add('opened') }
  const choose = () => { reveal(); input.click() }
  const drop = button('选择 ZIP 文件', undefined, choose, false, 'wl-drop')
  drop.replaceChildren(icon(Upload, 28), el('strong', '', '拖入模板压缩包'), el('span', '', '或点击选择 .zip 文件'))
  const content = div('wl-zip')
  const status = div('wl-status')
  status.setAttribute('role', 'status')
  const submit = button('导入并打开项目', undefined, undefined, false, 'primary')
  const exit = button('关闭导入', X, close)
  pane.append(div('wl-heading', el('h2', '', '导入 LaTeX 项目'), exit),
    div('wl-scroll', input, drop, status, content), submit)
  let busy = false
  function reset() {
    content.replaceChildren()
    submit.hidden = true
    submit.onclick = null
    status.textContent = '支持已有论文或模板，解压后不超过 100 MB。'
  }
  reset()
  async function preview(file: File) {
    if (busy) return
    reveal()
    reset()
    if (!file.name.toLowerCase().endsWith('.zip') || file.size > 100 * 1024 * 1024) {
      status.textContent = '请选择不超过 100 MB 的 ZIP 文件。'
      return
    }
    status.textContent = '正在检查模板…'
    busy = drop.disabled = true
    try {
      const info = await api<{files: Entry[]; main: string}>('/import/preview', form({ file }))
      status.textContent = ''
      const name = field('项目名称', file.name.slice(0, -4))
      const main = select('主文件', info.files.filter(f => f.kind === 'file' && /\.tex$/i.test(f.path))
        .map(f => [f.path, f.path]), info.main)
      const remove = button('移除压缩包', X, reset)
      content.append(div('wl-attachment', icon(FileArchive, 23),
        div('', el('span', '', file.name), el('small', '', Math.ceil(file.size / 1024) + ' KB')), remove),
        label('项目名称', name), label('主文件', main), el('strong', '', '模板文件'), templateTree(info.files))
      submit.hidden = false
      submit.onclick = () => run(async () => {
        if (busy) return
        if (!name.value.trim()) { name.focus(); return }
        const parentId = parent()
        busy = submit.disabled = drop.disabled = remove.disabled = true
        try {
          const data = form({ file, main: main.value, name: name.value.trim(), ...(parentId ? {parentId} : {}) })
          const project = await api<Project>('/import', data)
          reset()
          pane.classList.remove('opened')
          await imported(project)
        } finally { busy = submit.disabled = drop.disabled = remove.disabled = false }
      })
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : '无法导入该模板。'
    } finally { busy = drop.disabled = false }
  }
  input.onchange = () => {
    const file = input.files?.[0]
    input.value = ''
    if (file) run(() => preview(file))
  }
  return { pane, choose, preview, close }
}

export function createLibrary(sheet: HTMLElement, open: (p: Project) => Promise<void>, opened: ReadonlyMap<string,unknown>,
  example?: () => Promise<void>) {
  const nav = el('aside','wl-nav'), center = div('wl-center'), heading = el('h2')
  const search = field('搜索项目')
  search.type = 'search'
  const list = div('wl-list'), count = div('wl-count')
  const actions = div('wl-actions')
  actions.dataset.guide = 'write-start'
  const reveal = button('展开项目库',PanelLeftOpen, () => {
    sheet.classList.remove('wl-collapse')
    sheet.classList.add('wl-open')
  })
  const hide = () => sheet.classList.remove('wl-open')
  center.append(div('wl-heading',reveal,heading,div('wl-search', icon(Search),search)),actions,list,count)
  let projects: Project[] = [], byId = new Map<string,Project>(), location = 'all'
  let requestId = 0, active = '', grid = get('libraryGrid',false)
  const closedFolders = new Set<string>()
  const showRecovery = recoveryDialog(sheet, load)
  const target = () => names.has(location) ? null : location
  const imported = async (p: Project) => {
    active = p.id
    search.value = ''
    if (!target()) location = 'all'
    await load()
    await open(p)
  }
  const upload = importPane(imported, target)
  sheet.append(nav,center,upload.pane)
  sheet.ondragover = event => {
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    sheet.classList.add('wl-hover')
  }
  sheet.ondragleave = e => { if (!sheet.contains(e.relatedTarget as Node)) sheet.classList.remove('wl-hover') }
  sheet.ondrop = e => {
    e.preventDefault()
    sheet.classList.remove('wl-hover')
    const file = e.dataTransfer?.files[0]
    if (file) run(() => upload.preview(file))
  }
  sheet.onkeydown = e => {
    if (e.key === 'Escape') {
      if (upload.pane.classList.contains('opened')) upload.close()
      hide()
    }
  }
  sheet.onpointerdown = e => { if (!nav.contains(e.target as Node)) hide() }
  search.oninput = renderList

  async function load() {
    const id = ++requestId
    try {
      const items = await api<Project[]>('/projects')
      if (id !== requestId) return items
      projects = items
      byId = new Map(projects.map(p => [p.id, p]))
      if (target() && byId.get(location)?.deleted !== false) location = 'all'
      render()
      return projects
    } catch (e) {
      if (id === requestId) list.replaceChildren(div('wl-empty','暂时无法打开项目库', button('重试',undefined,load)))
      throw e
    }
  }
  function switchTo(id: string) {
    active = ''
    search.value = ''
    location = id
    hide()
    render()
  }
  function chain(p: Project) {
    const result = [p]
    while (p.parentId && byId.has(p.parentId)) {
      p = byId.get(p.parentId)!
      result.unshift(p)
    }
    return result
  }
  function editable(p: Project) {
    if (projects.some(item => opened.has(item.id) && chain(item).includes(p))) {
      throw new Error('请先关闭相关论文标签，再更改项目或文件夹。')
    }
  }
  function checkTrashAction(p: Project) {
    if (projects.some(item => item.recoveryPending && chain(item).includes(p))) {
      throw new Error('此文件夹中有待恢复的项目，请先点击标有「待恢复」的项目进行处理。')
    }
  }
  async function create() {
    const name = await ask('新建项目', field('项目名称'), '', '创建并打开')
    if (name) await imported(await api<Project>('/projects', { name, parentId: target() }))
  }
  async function newFolder() {
    const parentId = target()
    const name = await ask('新建文件夹',field('文件夹名称'))
    if (!name) return
    await api('/projects', { kind:'folder', parentId, name })
    if (parentId) closedFolders.delete(parentId)
    await load()
  }
  function show(p: Project) {
    if (p.recoveryPending) return showRecovery(p)
    if (p.deleted) return
    return p.kind === 'folder' ? switchTo(p.id) : open(p)
  }
  async function download(p: Project) {
    const zip = await request(pathOf(p.id) + '/export')
    const a = el('a')
    a.download = p.name + '.zip'
    a.href = URL.createObjectURL(await zip.blob())
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 30_000)
  }
  function options(p: Project, anchor: HTMLElement | DOMRect) {
    if (p.recoveryPending) return showRecovery(p)
    const path = pathOf(p.id), folder = p.kind === 'folder'
    const patch = async (body: object) => {
      await api(path, body, 'PATCH')
      await load()
    }
    if (p.deleted) {
      checkTrashAction(p)
      menu(sheet, anchor, { '恢复': () => patch({deleted:false}), '永久删除': async () => {
        editable(p)
        if (!await ask('永久删除', null, '永久删除「'+p.name+'」及其内容和历史版本？此操作无法撤销。', '永久删除')) return
        await api(path + '/purge', {confirm:true})
        await load()
      } })
      return
    }
    const actions: Record<string,()=>unknown> = {'打开': () => show(p)}
    if (!folder) {
      actions[p.favorite ? '取消收藏' : '收藏'] = () => patch({favorite:!p.favorite})
      actions['导出 ZIP'] = () => download(p)
      actions['复制项目'] = async () => {
        const name = await ask('复制项目',field('项目名称',p.name + ' 副本'),'复制当前论文文件，不含历史版本和 Skills。')
        if (name) await imported(await api<Project>(path + '/copy', {name}))
      }
    }
    actions['重命名'] = async () => {
      editable(p)
      const name = await ask('重命名',field('名称',p.name))
      if (name && name !== p.name) await patch({name})
    }
    actions['移动到…'] = async () => {
      editable(p)
      const folders = projects.filter(f => !f.deleted && f.kind === 'folder' && !chain(f).includes(p))
      const input = select('目标文件夹',[['root','项目库'], ...folders.sort(byName)
        .map((f): [string,string] => [f.id,chain(f).map(x=>x.name).join(' / ')])],p.parentId ?? 'root')
      const choice = await ask('移动到',input)
      if (choice) await patch({parentId: choice === 'root' ? null : choice})
    }
    actions['移入回收站'] = async () => {
      checkTrashAction(p)
      editable(p)
      if (await ask('移入回收站', null, '将「' + p.name + '」' + (folder ? '及其内容' : '') + '移入回收站？', '移入回收站')) {
        await patch({deleted:true})
      }
    }
    menu(sheet, anchor, actions)
  }
  function more(p: Project) {
    const b = button(p.name + ' 的更多操作', Ellipsis, () => options(p,b),false,'wl-more')
    return b
  }
  function context(p: Project, node: HTMLElement) {
    node.oncontextmenu = e => {
      e.preventDefault()
      run(() => options(p, new DOMRect(e.clientX,e.clientY)))
    }
  }
  function renderNav() {
    const section = (id:string, shape:IconNode) => {
      const b = button(names.get(id)!,shape,()=>switchTo(id),true,'wl-location')
      if (location === id) b.setAttribute('aria-current','page')
      return b
    }
    const collapse = button('折叠项目库',ChevronsLeft,()=>{ hide(); sheet.classList.add('wl-collapse') })
    const tree = div('wl-folders')
    const folders = projects.filter(p=>p.kind === 'folder' && !p.deleted).sort(byName)
    const append = (parent: string|null, depth: number) => {
      for (const folder of folders.filter(p => p.parentId === parent)) {
        const hasChildren = folders.some(p => p.parentId === folder.id)
        const collapsed = closedFolders.has(folder.id)
        const toggle = button(collapsed ? '展开文件夹' : '折叠文件夹',collapsed ? ChevronRight : ChevronDown,()=>{
          if (collapsed) closedFolders.delete(folder.id)
          else closedFolders.add(folder.id)
          renderNav()
        })
        const b = button(folder.name, location === folder.id ? FolderOpen : Folder,()=>switchTo(folder.id))
        b.append(el('span','',folder.name))
        const row = div('wl-branch',hasChildren ? toggle : el('span'), b, more(folder))
        row.style.paddingLeft = Math.min(depth * 13, 60) + 'px'
        if (location === folder.id) row.setAttribute('aria-current','page')
        context(folder,row)
        tree.append(row)
        if (!collapsed && hasChildren) append(folder.id,depth+1)
      }
    }
    append(null,0)
    nav.replaceChildren(div('wl-heading',el('h2','','项目库'),collapse), section('all', Layers),
      section('recent', Clock3),section('favorites',Star),
      div('wl-folder-head', el('strong','','文件夹'),button('添加文件夹',FolderPlus,newFolder)),tree,section('trash',Trash2))
  }
  function renderList() {
    const q = search.value.trim().toLowerCase()
    const trash = location === 'trash'
    const rows = projects.filter(p => {
      if (!p.name.toLowerCase().includes(q)) return false
      if (trash) return p.deleted && (p.recoveryPending || !p.parentId || !byId.get(p.parentId)?.deleted)
      if (p.deleted || p.kind === 'folder') return false
      if (location === 'recent') return Date.now() - Date.parse(p.modified) <= 30 * 86400000
      if (location === 'favorites') return p.favorite
      return location === 'all' || p.parentId === location
    })
    count.textContent = rows.length + (trash ? ' 个项目或文件夹' : ' 个项目')
    list.replaceChildren()
    list.classList.toggle('grid', grid)
    if (!rows.length) {
      const reason = q ? '没有匹配的项目' : trash ? '回收站为空' :
        location === 'favorites' ? '暂无收藏' : location === 'recent' ? '最近 30 天没有编辑记录' : '暂无论文项目'
      const empty = div('wl-empty', icon(FolderOpen, 34),el('strong','',reason))
      if (q) empty.append(button('清空搜索',undefined,()=>{ search.value=''; renderList() }))
      else if (!trash && location !== 'favorites') empty.append(el('span','','新建空白项目，或拖入 LaTeX 模板压缩包。'))
      list.append(empty)
      return
    }
    if (!grid) list.append(div('wl-row wl-columns',el('span','','项目名称'),el('span','','主文件'),el('span','','修改时间')))
    for (const p of rows) {
      const directory = p.kind === 'folder'
      const name = button(p.name, directory ? Folder : FileCode2, () => show(p),false,'wl-name')
      name.append(el('span','',p.name))
      if (p.favorite) name.append(icon(Star,14))
      if (p.recoveryPending) {
        name.append(el('span','ww-conflict','待恢复'))
        name.setAttribute('aria-description', '待恢复，查看恢复说明')
        name.setAttribute('aria-haspopup', 'dialog')
      }
      const main = el('span','', directory ? '文件夹' : p.main)
      main.title = p.main
      const row = div('wl-row',name,main,el('time','',displayTime(p.modified)),more(p))
      row.classList.toggle('selected',active === p.id)
      if (trash) name.onclick = () => run(() => options(p, name))
      row.onpointerdown = () => {
        list.querySelector('.selected')?.classList.remove('selected')
        row.classList.add('selected')
        active = p.id
      }
      row.ondblclick = e => { if (!(e.target as Element).closest('button')) run(() => show(p)) }
      context(p,row)
      list.append(row)
    }
  }
  function render() {
    renderNav()
    heading.textContent = names.get(location) || byId.get(location)?.name || '全部项目'
    heading.title = heading.textContent
    const view = (mode:boolean) => {
      const b = button(mode ? '网格视图' : '列表视图', mode ? LayoutGrid : List, () => {
        grid = mode
        set('libraryGrid',grid)
        render()
      })
      b.setAttribute('aria-pressed',String(grid === mode))
      return b
    }
    actions.replaceChildren()
    if (location !== 'trash') {
      const pick = button('导入 ZIP', Upload, upload.choose, true, 'wl-pick')
      pick.dataset.guide = 'write-import'
      actions.append(button('新建项目', Plus, create, true, 'primary'), pick)
      if (example) {
        const sample = button('示例论文', BookOpen, example, true)
        sample.dataset.guide = 'write-example'
        actions.append(sample)
      }
      actions.append(button('新建文件夹', FolderPlus, newFolder, true))
    }
    actions.append(skillManagerButton(), div('wl-views',view(false),view(true)))
    renderList()
  }
  render()
  return {load,create}
}
