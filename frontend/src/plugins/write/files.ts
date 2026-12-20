import { FileCode, FolderPlus, FilePlus, Upload, Folder, Check, ChevronDown, ChevronRight } from 'lucide'
import {
  api,
  button,
  div,
  el,
  field,
  icon,
  popover,
  ask,
  menu,
  form,
  select,
  dialog,
  base,
  pathOf,
  run,
  type Entry,
  type Project,
} from './ui'

interface FileHooks {
  project: () => Project
  entries: () => Entry[]
  current: () => string
  open: (p: string, line?: number) => Promise<void>
  modify: (operation: (p: Project) => Promise<Project>, preferred?: string) => Promise<void>
}

export function fileTree(owner: HTMLElement, anchor: HTMLElement, hooks: FileHooks) {
  if (owner.querySelector('.ww-tree')) {
    owner.querySelector('.ww-tree')?.remove()
    return
  }
  let project = hooks.project()
  const prefix = pathOf(project.id)
  const pop = popover(owner, anchor, 'ww-tree')
  const search = field('搜索文件…'),
    list = div('ww-files')
  let entries = hooks.entries()
  const expanded = new Set(
    entries
      .filter((e) => e.kind === 'folder' && (hooks.current().startsWith(e.path + '/') || e.path === 'sections'))
      .map((e) => e.path),
  )
  function edit(action: string, path: string, to?: string) {
    return hooks.modify(
      (p) => api<Project>(prefix + '/file', { revision: p.revision, action, path, to }),
      action === 'create' ? path : action === 'move' && hooks.current() === path ? to : undefined,
    )
  }
  async function create(folder: boolean, parent = '') {
    pop.remove()
    const missingMain = !entries.some(item => item.path === project.main && item.kind === 'file')
    const name = await ask(
      folder ? '新建文件夹' : '新建文件',
      field('项目相对路径', !folder && !parent && missingMain ? project.main : parent + (folder ? '' : 'untitled.tex')),
    )
    if (name) await edit(folder ? 'mkdir' : 'create', name)
  }
  function upload(parent = '') {
    const input = el('input')
    input.type = 'file'
    input.multiple = true
    input.onchange = () =>
      run(async () => {
        pop.remove()
        for (const file of input.files || [])
          await hooks.modify((p) =>
            api<Project>(prefix + '/upload', form({ revision: p.revision, path: parent + file.name, file })),
          )
      })
    input.click()
  }
  function more(row: HTMLElement, e: Entry) {
    const path = e.path,
      folder = e.kind === 'folder'
    const parent = path.slice(0, path.lastIndexOf('/') + 1)
    const actions: Record<string, () => unknown> = {}
    if (folder) {
      actions['新建文件'] = () => create(false, path + '/')
      actions['新建文件夹'] = () => create(true, path + '/')
      actions['上传文件'] = () => upload(path + '/')
    } else {
      if (/\.tex$/i.test(path) && project.main !== path)
        actions['设为主文件'] = () => {
          pop.remove()
          return hooks.modify((p) => api<Project>(prefix, { main: path, revision: p.revision }, 'PATCH'))
        }
      actions['下载文件'] = () => {
        const a = el('a')
        a.href = base + prefix + '/file?path=' + encodeURIComponent(path)
        a.download = path.slice(parent.length)
        a.click()
      }
    }
    for (const [name, action] of [
      ['重命名或移动', 'move'],
      ['复制到…', 'copy'],
    ])
      actions[name] = async () => {
        pop.remove()
        const to = await ask(name, field('目标路径', path), '输入相对项目根目录的路径，可包含文件夹。')
        if (to && to !== path) await edit(action, path, to)
      }
    actions['删除'] = async () => {
      pop.remove()
      if (
        await ask(
          '删除' + (folder ? '文件夹' : '文件'),
          null,
          '删除「' + path + '」' + (folder ? '及全部子文件' : '') + '？可在版本历史中恢复。',
          '删除',
        )
      )
        await edit('delete', path)
    }
    menu(pop, row, actions)
  }
  function render() {
    list.replaceChildren()
    const q = search.value.trim().toLowerCase()
    function append(prefix: string, depth: number) {
      const children = entries
        .filter((e) => e.path.slice(0, e.path.lastIndexOf('/') + 1) === prefix)
        .sort(
          (a, b) =>
            Number(b.path === project.main) - Number(a.path === project.main) ||
            Number(a.kind === 'file') - Number(b.kind === 'file') ||
            a.path.localeCompare(b.path),
        )
      for (const e of children) {
        if (
          q &&
          !e.path.toLowerCase().includes(q) &&
          !entries.some((child) => child.path.startsWith(e.path + '/') && child.path.toLowerCase().includes(q))
        )
          continue
        const folder = e.kind === 'folder',
          open = !!q || expanded.has(e.path)
        const row = button(e.path)
        row.replaceChildren()
        row.style.paddingLeft = depth * 17 + 5 + (folder ? 0 : 21) + 'px'
        if (folder) row.append(icon(open ? ChevronDown : ChevronRight, 13))
        row.append(icon(folder ? Folder : FileCode), el('span', '', e.path.slice(prefix.length)))
        if (e.path === project.main) row.append(el('small', '', '主文件'))
        if (e.path === hooks.current()) {
          row.classList.add('active')
          row.append(icon(Check, 14))
        }
        row.onclick = () =>
          run(async () => {
            if (!folder) {
              pop.remove()
              await hooks.open(e.path)
            } else {
              if (expanded.has(e.path)) expanded.delete(e.path)
              else expanded.add(e.path)
              render()
            }
          })
        row.oncontextmenu = (event) => {
          event.preventDefault()
          more(row, e)
        }
        list.append(row)
        if (folder && open) append(e.path + '/', depth + 1)
      }
    }
    append('', 0)
    if (!list.childElementCount) list.textContent = '没有匹配的文件'
  }
  pop.append(
    div(
      'ww-row',
      el('strong', 'ww-grow', '项目文件'),
      button('上传文件', Upload, () => upload()),
      button('新建文件', FilePlus, () => create(false)),
      button('新建文件夹', FolderPlus, () => create(true)),
    ),
    search,
    list,
    el('small', '', '右键文件可重命名、移动或设为主文件。'),
  )
  pop.addEventListener('files-updated', () => {
    project = hooks.project()
    entries = hooks.entries()
    pop.querySelector('.ww-menu')?.remove()
    render()
  })
  search.oninput = render
  render()
  search.focus()
}

export type Diff = { path: string; diff: string; added?: number; removed?: number }
export function changes(items: Diff[]) {
  const holder = div('ww-list')
  for (const item of items) {
    const lines = item.diff.split('\n'),
      pre = el('pre')
    for (const line of lines) {
      const span = el('span', '', line + '\n')
      if (/^[+-]/.test(line))
        span.style.color = line[0] === '+' ? 'light-dark(#13703b,#84dc9d)' : 'light-dark(#b3322d,#ffa698)'
      pre.append(span)
    }
    const title = el('strong', 'ww-diff-title', item.path)
    if (item.added != null && item.removed != null) {
      title.append(el('span', 'ww-added', '+' + item.added), el('span', 'ww-removed', '−' + item.removed))
    }
    holder.append(title, pre)
  }
  if (!items.length) holder.append(el('p', 'muted', '文件内容相同。'))
  return holder
}
export async function taskChanges(project: Project, before: string, after: string, undo?: () => Promise<void>) {
  const query = new URLSearchParams({fromRevision: before, toRevision: after})
  const items = await api<Diff[]>(pathOf(project.id) + '/diff?' + query)
  const {body, foot, close} = dialog('小编的文件更改', 'ww-task-diff')
  body.append(changes(items))
  foot.append(button('关闭', undefined, close))
  if (undo && items.length) foot.append(button('撤销本次任务', undefined, async () => {
    if (!await ask('撤销本次任务', null, '将恢复到任务开始时的项目内容，对话和历史版本会保留。', '确认撤销')) return
    await undo()
    close()
  }, false, 'outline'))
}
export async function versions(hooks: FileHooks, before?: string) {
  const p = hooks.project(),
    url = pathOf(p.id)
  const log = await api<{ revision: string; label: string; modified: string }[]>(url + '/history')
  const { body, foot, close } = dialog('版本历史')
  const choices = log.map(
    (x) => [x.revision, new Date(x.modified).toLocaleString() + ' · ' + x.label] as [string, string],
  )
  // The current autosave can be ahead of the most recent named version.
  if (!choices.some(([id]) => id === p.revision)) choices.unshift([p.revision, '当前工作区'])
  const from = select('历史版本', choices, choices.some(([id]) => id === before) ? before : choices[1]?.[0] || p.revision)
  const to = select('比较版本', choices, p.revision)
  const diffs = div('ww-list')
  let version = 0
  async function render() {
    const stamp = ++version
    diffs.textContent = '正在读取差异…'
    const result = await api<Diff[]>(url + '/diff?fromRevision=' + from.value + '&toRevision=' + to.value)
    if (stamp === version) diffs.replaceChildren(changes(result))
  }
  from.onchange = to.onchange = () => run(render)
  from.className = to.className = 'ww-grow'
  body.append(div('ww-row', from, '→', to), diffs)
  foot.append(
    button(
      '保存快照',
      undefined,
      async () => {
        const name = await ask('保存快照', field('快照名称'))
        if (name) {
          await hooks.modify((current) =>
            api<Project>(url + '/history', { revision: current.revision, label: name }),
          )
          close()
        }
      },
      false,
      'outline',
    ),
    div('ww-grow'),
    button('关闭', undefined, close),
    button(
      '恢复左侧版本',
      undefined,
      async () => {
        if (
          await ask(
            '恢复版本',
            null,
            '将恢复到「' + from.selectedOptions[0].text + '」，当前内容仍可通过版本历史找回。',
            '恢复',
          )
        ) {
          await hooks.modify((current) => {
            if (current.revision !== p.revision) throw Error('项目已更新，请重新打开版本历史核对。')
            return api<Project>(url + '/restore', { revision: p.revision, target: from.value })
          })
          close()
        }
      },
      false,
      'primary',
    ),
  )
  await render()
}

export function projectSearch(hooks: FileHooks) {
  const { body, foot, close } = dialog('项目内查找与替换')
  const q = field('查找文本'),
    replace = field('替换为'),
    results = div('ww-list')
  const submit = button('查找', undefined, find, false, 'outline')
  const apply = button(
    '全部替换',
    undefined,
    async () => {
      if (!(await ask('替换全部匹配项', null, '将在当前项目的源码和文献文件中替换所有匹配项。', '确认替换')))
        return
      await hooks.modify((p) =>
        api<Project>(pathOf(p.id) + '/replace', {
          revision: p.revision,
          query: q.value,
          replacement: replace.value,
        }),
      )
      close()
    },
    false,
    'primary',
  )
  apply.disabled = true
  let version = 0
  async function find() {
    const stamp = ++version
    if (!q.value) return
    const data = await api<{ count: number; rows: { path: string; line: number; sample: string }[] }>(
      pathOf(hooks.project().id) + '/find',
      { query: q.value },
    )
    if (stamp !== version) return
    apply.disabled = !data.count
    results.replaceChildren(el('small', '', '共 ' + data.count + ' 处匹配，最多显示 100 行。'))
    for (const r of data.rows)
      results.append(
        button(r.path + ' · ' + r.line + '  ' + r.sample, undefined, () => {
          close()
          return hooks.open(r.path, r.line)
        }),
      )
  }
  q.oninput = () => {
    version++
    apply.disabled = true
  }
  q.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) run(find)
  }
  body.append(div('ww-row', q, replace, submit), results)
  q.className = replace.className = 'ww-grow'
  foot.append(button('取消', undefined, close), apply)
  q.focus()
}
