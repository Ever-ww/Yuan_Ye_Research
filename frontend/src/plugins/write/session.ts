import { compareDraft, draftBackup } from './draft'
import {
  ChevronDown,
  CloudCheck,
  Ellipsis,
  FileSearch,
  GitBranch,
  Maximize2,
  Minimize2,
  History,
  PanelLeft,
  Columns2,
  Sigma,
  Table2,
  X,
  Crosshair,
  Save,
  Download,
  RefreshCw,
} from 'lucide'
import {
  api,
  ask,
  base,
  button,
  div,
  el,
  get,
  icon,
  menu,
  notify,
  pathOf,
  request,
  run,
  set,
  type Entry,
  type Project,
} from './ui'
import { createAssistant } from './assistant'
import type { TaskChanges } from './writer-stream'
import { createAssetView } from './asset'
import { createBuild } from './build'
import { createEditor } from './editor'
import { fileTree, projectSearch, taskChanges, versions } from './files'
import { formula, table } from './inserts'
import { createPreview } from './preview'
import { events } from './settings'
import { enabledSkills, projectSkills } from './project-skills'
import { translate } from './translate'

export type Tree = { project: Project; files: Entry[]; buildKey?: string; taskActive?: boolean; taskUncertain?: boolean }
export type Session = ReturnType<typeof createSession>
type Mode = 'draft' | 'refine'

export function createSession(initial: Tree) {
  const id = initial.project.id,
    url = pathOf(id)
  let data = initial,
    current = '',
    fileTabs = get<string[]>(id + '.files', []),
    saved = '',
    pending = false,
    disposed = false
  let mutating = false,
    assistantBusy = false,
    saving: Promise<void> | undefined,
    saveTimer = 0,
    references: string[] = []
  let mode = get<Mode>(id + '.mode', get<Mode>('mode', 'draft'))
  let buildKey = initial.buildKey
  let conflict: {disk?: string} | undefined
  let syncing: Promise<void> | undefined
  let syncError = ''
  const life = new AbortController()
  const backup = draftBackup(id)
  let savedDraft = ''
  function preserve() {
    if (pending && current) savedDraft = backup.keep(current, editor.value(), conflict ? '' : project().revision)
  }
  const root = div('ww-project'),
    tabs = div('ww-filetabs'),
    edit = div('ww-edit')
  const head = div('ww-topline', tabs)
  const asset = createAssetView()
  const missingName = el('p', 'muted')
  const rebuild = button('新建空白主文件', undefined, () => {
    const {main, revision} = project()
    return modify(() => api<Project>(url + '/file', {action:'create', path:main, revision}), main)
  }, false, 'outline')
  const missing = div('ww-asset',
    div('ww-empty-source', missingName, div('ww-row', rebuild, button('从历史恢复', undefined, () => showHistory()))))
  missing.hidden = true
  const code = div('ww-code', head, edit, asset.pane, missing),
    pdf = div('ww-pdf'),
    bot = div('ww-assistant')
  const row = div('ww-row-handle'),
    col = div('ww-col'),
    grid = div('ww-grid', code, bot, pdf, row, col)
  const saveText = el('span', '', '已保存')
  const status = div('ww-status', icon(CloudCheck), saveText)
  const project = () => data.project
  const fileHooks = { project, entries: () => data.files, current: () => current, open, modify }
  const showSkills = () => projectSkills(project())
  const showHistory = (before?: string, after?: string) =>
    run(async () => {
      if (before && after) {
        const canUndo = !assistantBusy && !data.taskActive && !pending && after === project().revision
        return taskChanges(project(), before, after, canUndo ? () => undoTask(before, after) : undefined)
      }
      await flush()
      await versions(fileHooks, before)
    })
  const transient = (text: string, rect: DOMRect) => translate(root, text, rect)
  const source = (path: string, line: number, column?: number) => run(() => open(path, line, column))
  const preview = createPreview(pdf, id, {
    quote: (ref) => {
      assistant.quote(ref)
      revealBot()
    },
    translate: transient,
    source,
    notify,
    showLog: () => build.log.click(),
  })
  const build = createBuild(root, {
    project,
    flush,
    render: async (result) => {
      if (result.buildKey !== undefined) buildKey = result.buildKey
      if (!pending) editor.diagnose(project().revision === result.revision ? result.issues : [])
      await preview.refresh(result)
      if (pending || disposed || !result.revision) return
      if (result.previewWithErrors) state('预览有误，请查看日志', true)
      else if (result.ok)
        state(project().revision === result.revision ? '编译成功' : '源码已更新')
      else state(result.hasPdf ? '编译失败，保留旧预览' : '编译失败', true)
    },
    source: open,
    fix: (result) => {
      revealBot()
      assistant.fix(result)
    },
  })
  const editor = createEditor(root, edit, id, {
    edited,
    save: flush,
    build: () => run(() => build.build()),
    references: () => references,
    quote: (ref) => {
      assistant.quote(ref)
      revealBot()
    },
    translate: transient,
    locate: (line, column) => {
      run(async () => {
        await flush()
        await preview.locate(current, line, column)
      })
    },
    formula: () => run(() => editor.operation(formula)),
  })
  function updateLock() {
    editor.lock(mutating || !current || edit.hidden)
    assistant.refreshActions()
  }
  const assistant = createAssistant(bot, {
    project,
    mode: () => mode,
    path: () => edit.hidden ? project().main : current,
    flush,
    history: showHistory,
    lock: (value) => {
      if (value && (mutating || !current || disposed || build.busy())) throw Error('请等待项目加载或编译完成后再发送。')
      if (value && data.taskActive) throw Error('小编仍在编辑本项目，请等待当前任务完成。')
      assistantBusy = value
      if (disposed) return
      rebuild.disabled = value || !!data.taskActive
      build.lock(value || !!data.taskActive)
      if (!value) run(async () => {
        await synchronize(true)
        if (!disposed && pending && !conflict && !data.taskActive && !mutating && !assistantBusy) await flush()
      })
    },
    skills: () => enabledSkills(id),
    showSkills,
    compile: () => build.build(),
    engine: build.engine,
    recovered: async () => { await synchronize(true) },
    showBuild: (kind, revision) => {
      if (kind === 'log') return build.openLog(revision)
      preview.reveal(revision)
    },
    applied: async () => {
      await synchronize(true)
      if (pending && !disposed) await flush()
    },
    undoBlocked: () => data.taskActive || mutating ? '请等待项目更新完成'
      : pending || saving ? '请先保存或处理未保存的源码改动' : '',
    undo: undoTask,
  })
  async function undoTask(before: string, after: string) {
    if (pending || after !== project().revision) throw Error('项目已更改，请从版本历史核对。')
    await modify(() => api<Project>(url + '/restore', { revision: after, target: before }))
    if (!disposed) await build.build(true)
  }
  const resolve = button('对比与合并', undefined, () => {
    if (!conflict) return
    const file = current, revision = project().revision, draft = editor.value()
    const action = conflict.disk === undefined ? 'create' : 'save'
    compareDraft(file, draft, conflict.disk, async (text) => {
      if (disposed || file !== current || revision !== project().revision || draft !== editor.value() ||
          !conflict || mutating || data.taskActive || assistantBusy) throw Error('项目已更新，请重新对比后再合并。')
      mutating = true
      updateLock()
      try {
        if (text !== undefined) await api<Project>(url + '/file', {action, path: file, revision, text})
        await reload()
        pending = false
        clearConflict()
        if (text !== undefined) build.schedule()
      } finally {
        mutating = false
        if (!disposed) updateLock()
      }
    })
  })
  const warning = el('span')
  const banner = div('ww-conflict', warning, resolve)
  banner.setAttribute('role', 'alert')
  banner.hidden = true
  const finish = button('结束记录', undefined, async () => {
    const revision = project().revision
    if (!await ask('结束记录', null, '请先在 Orca 确认任务已经结束。YY 会记录当前文件变更，此操作无法停止仍在运行的任务。', '确认结束记录')) return
    finish.disabled = true
    try {
      const changes = await api<TaskChanges>(url + '/assistant/finish', {confirm:true, revision})
      await synchronize(true)
      if (changes.files.length) showHistory(changes.before, changes.revision)
      else notify('已结束记录，项目文件没有变化。')
    } finally {
      finish.disabled = false
    }
  })
  const recovery = div('ww-conflict', el('span', '', '上次任务的状态尚未确认。请在 Orca 确认任务已结束后再结束记录。'), finish)
  recovery.setAttribute('role', 'alert')
  recovery.hidden = !initial.taskUncertain
  const tree = button('项目文件', Ellipsis, () => fileTree(root, tree, fileHooks))
  const wide = button('放大源码', Maximize2, () => enlarge(!code.classList.contains('wide')))
  const latex = button('LaTeX', undefined, () =>
    menu(root, latex, {
      插入表格: () => editor.operation((_, replace) => table(replace)),
      编辑公式: () => editor.operation(formula),
      项目内查找替换: async () => {
        await flush()
        projectSearch(fileHooks)
      },
      重新加载文件: refresh,
      增大字号: () => resizeFont(1),
      减小字号: () => resizeFont(-1),
    }),
  )
  latex.append(icon(ChevronDown, 13))
  const sourceTools = div(
    'ww-source-tools',
    button('可视化表格', Table2, () => editor.operation((_, replace) => table(replace))),
    button('公式编辑器', Sigma, () => editor.operation(formula)),
    button('定位 PDF', Crosshair, async () => {
      await flush()
      const s = editor.selection()
      await preview.locate(current, s.start, s.column)
    }),
    latex,
  )
  head.append(sourceTools, asset.download, wide, tree)
  const save = button('保存源码', Save, flush)
  const draft = button('初稿模式', PanelLeft, () => layout('draft'), true)
  const refine = button('微调模式', Columns2, () => layout('refine'), true)
  const modes = div('ww-mode', draft, refine)
  const skills = button('Skills', GitBranch, showSkills, true)
  const history = button('版本历史', History, () => showHistory())
  modes.dataset.guide = 'write-layout'
  tree.dataset.guide = 'write-files'
  sourceTools.dataset.guide = 'write-inserts'
  edit.dataset.guide = 'write-editor'
  skills.dataset.guide = 'write-skills'
  history.dataset.guide = 'write-history'
  root.append(
    div(
      'ww-tools',
      div(
        'ww-row',
        save,
        status,
        button('重新加载项目', RefreshCw, refresh),
        button('项目内查找', FileSearch, async () => {
          await flush()
          projectSearch(fileHooks)
        }),
      ),
      modes,
      div(
        'ww-row',
        skills,
        history,
        button('导出项目', Download, async () => {
          await flush()
          const a = el('a')
          a.href = base + url + '/export'
          a.download = project().name + '.zip'
          a.click()
        }),
        build.log,
        build.toolbar,
      ),
    ),
    recovery,
    banner,
    grid,
  )

  function revealBot() {
    if (code.classList.contains('wide')) enlarge(false)
    if (root.clientWidth < 700) bot.scrollIntoView({ block: 'nearest' })
  }
  function enlarge(value: boolean) {
    code.classList.toggle('wide', value)
    wide.title = (value ? '还原' : '放大') + (edit.hidden ? '文件预览' : '源码')
    wide.setAttribute('aria-label', wide.title)
    wide.replaceChildren(icon(value ? Minimize2 : Maximize2))
  }
  function font() {
    edit.style.setProperty('--editor-font', get<number>('size', 15) + 'px')
  }
  function resizeFont(delta: number) {
    set('size', Math.max(12, Math.min(24, get<number>('size', 15) + delta)))
    events.dispatchEvent(new Event('change'))
  }
  events.addEventListener('change', font, { signal: life.signal })
  font()
  function layout(next: Mode) {
    preview.restore()
    mode = next
    set(id + '.mode', mode)
    root.dataset.mode = mode
    for (const [b, value] of [
      [draft, mode === 'draft'],
      [refine, mode === 'refine'],
    ] as const) {
      b.classList.toggle('active', value)
      b.setAttribute('aria-pressed', String(value))
    }
    leftSplit.restore()
    topSplit.restore()
  }
  function splitter(handle: HTMLElement, axis: 'left' | 'top') {
    const vertical = axis === 'left'
    const key = () => vertical ? id + mode + '.left' : id + '.top'
    const initial = () => vertical ? (mode === 'draft' ? 39 : 49) : 47
    const minimum = vertical ? 25 : 0
    handle.tabIndex = 0
    handle.setAttribute('role', 'separator')
    handle.setAttribute('aria-orientation', vertical ? 'vertical' : 'horizontal')
    handle.setAttribute('aria-label', vertical ? '调整左右宽度' : '调整上下高度')
    handle.setAttribute('aria-valuemin', String(minimum))
    handle.setAttribute('aria-valuemax', '75')
    // Zero means a collapsed editor, with its file tabs still visible at any window height.
    const tabHeight = () => grid.clientHeight ? head.offsetHeight * 100 / grid.clientHeight : 0
    const change = (value: number, persist = true) => {
      const size = !vertical && value <= tabHeight() ? 0 : Math.max(minimum, Math.min(75, value))
      grid.style.setProperty('--' + axis, size + '%')
      handle.setAttribute('aria-valuenow', String(Math.round(size)))
      if (!vertical) grid.classList.toggle('ww-folded', size === 0)
      if (persist) set(key(), size)
    }
    let offset = 0
    handle.onpointerdown = (e) => {
      const bounds = handle.getBoundingClientRect()
      offset = vertical ? e.clientX - bounds.left : e.clientY - bounds.top
      handle.setPointerCapture(e.pointerId)
    }
    handle.onpointermove = (e) => {
      if (!handle.hasPointerCapture(e.pointerId)) return
      const r = grid.getBoundingClientRect()
      change(100 * (vertical ? (e.clientX - r.left - offset) / r.width : (e.clientY - r.top - offset) / r.height))
    }
    const reset = () => change(initial())
    handle.ondblclick = reset
    handle.onkeydown = (e) => {
      const arrows = vertical ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown']
      if (!arrows.includes(e.key) && e.key !== 'Home' && e.key !== 'End') return
      e.preventDefault()
      if (e.key === 'Home') return change(minimum)
      if (e.key === 'End') return change(75)
      const current = parseFloat(grid.style.getPropertyValue('--' + axis))
      change((current || tabHeight()) + (e.key === arrows[0] ? -3 : 3))
    }
    return { reset, restore: () => change(get<number>(key(), initial()), false) }
  }
  const leftSplit = splitter(col, 'left')
  const topSplit = splitter(row, 'top')
  function revealSource() {
    preview.restore()
    if (mode === 'draft' && grid.classList.contains('ww-folded')) topSplit.reset()
  }
  layout(mode)
  root.onkeydown = (e) => {
    if (e.key === 'Escape' && !root.querySelector('.ww-pop')) enlarge(false)
  }
  function state(text: string, error = false) {
    saveText.textContent = text
    status.title = text
    status.toggleAttribute('data-error', error)
  }
  function edited() {
    pending = !!conflict || editor.value() !== saved
    assistant.refreshActions()
    clearTimeout(saveTimer)
    if (conflict) return
    const defer = assistantBusy || data.taskActive
    state(!pending ? '已保存' : defer ? '草稿待同步' : '等待保存')
    if (pending && !defer) saveTimer = window.setTimeout(() => run(flush), 650)
  }
  async function flush(): Promise<void> {
    clearTimeout(saveTimer)
    if (saving) return saving
    if (!pending || edit.hidden) return
    if (conflict) throw Error('磁盘和草稿同时有更新，请先对比与合并。')
    if (data.taskActive) throw Error('小编正在编辑。草稿会在任务完成后核对并保存。')
    saving = (async () => {
      while (pending) {
        const text = editor.value(),
          file = current
        state('保存中…')
        try {
          data.project = await api<Project>(url + '/file', {
            action: 'save',
            revision: project().revision,
            path: file,
            text,
          })
          saved = text
          // The hash in the last file listing predates this save. Compare text
          // on the next external change, including a revert to the original.
          const entry = data.files.find(entry => entry.path === file)
          if (entry) delete entry.hash
          pending = editor.value() !== text
          if (!pending) {
            clearConflict()
            state('已保存')
            if (!disposed) build.schedule()
            if (!disposed && file.endsWith('.bib')) updateReferences()
          }
        } catch (e) {
          pending = editor.value() !== saved
          preserve()
          state('保存失败 · 保留草稿', true)
          throw e
        }
      }
    })().finally(() => {
      saving = undefined
      if (!disposed) assistant.refreshActions()
    })
    return saving
  }
  function updateReferences() {
    if (!data.files.some((f) => f.path.endsWith('.bib'))) {
      references = []
      return
    }
    run(async () => {
      references = await api<string[]>(url + '/citations', undefined, 'GET', life.signal)
    })
  }
  const has = (p: string) => data.files.some((f) => f.kind === 'file' && f.path === p)
  function drawTabs() {
    tabs.replaceChildren()
    for (const path of fileTabs) {
      const label = button(path.split('/').at(-1)!, undefined, () => open(path))
      label.title = path
      label.setAttribute('aria-pressed', String(path === current))
      const tab = div('ww-tab', label)
      tab.title = path
      if (fileTabs.length > 1 || (edit.hidden && path !== project().main))
        tab.append(
          button('关闭 ' + path, X, async () => {
            const index = fileTabs.indexOf(path)
            if (current === path) await open(fileTabs[index + 1] ?? fileTabs[index - 1] ?? project().main)
            fileTabs = fileTabs.filter((p) => p !== path)
            drawTabs()
          }),
        )
      tab.classList.toggle('active', path === current)
      tabs.append(tab)
    }
    tabs.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    set(id + '.files', fileTabs)
    set(id + '.path', current)
  }
  let ticket = 0
  async function readFile(path: string) {
    const response = await request(url + '/file?path=' + encodeURIComponent(path), undefined, 'GET', life.signal)
    return response.headers.get('content-type')?.startsWith('text/plain')
      ? new TextDecoder('utf-8', {fatal:true}).decode(await response.arrayBuffer()).replace(/\r\n?/g, '\n')
      : response.blob()
  }
  async function load(path: string, force = false) {
    if (!has(path)) {
      if (!has(project().main) && path === project().main) return showEmpty()
      throw Error('文件不存在。')
    }
    if (!force && current === path) return
    const seq = ++ticket
    const content = await readFile(path)
    if (seq !== ticket || disposed) return
    display(path, content)
  }
  function showEmpty() {
    current = saved = ''
    editor.empty()
    asset.clear()
    rebuild.disabled = assistantBusy || !!data.taskActive
    missingName.textContent = '未找到主文件「' + project().main + '」'
    sourceTools.hidden = save.disabled = true
    missing.hidden = false
    drawTabs()
    state('缺少主文件', true)
  }
  function display(path: string, content: string | Blob, highlight = false) {
    missing.hidden = true
    if (typeof content === 'string') {
      const oldText = saved
      asset.clear()
      editor.show(path, content)
      saved = content
      if (highlight && oldText !== content) {
        const lines = content.split('\n'), previous = oldText.split('\n')
        let a = 0, b = 0
        while (a < lines.length && lines[a] === previous[a]) a++
        while (b < lines.length - a && b < previous.length - a &&
               lines[lines.length - b - 1] === previous[previous.length - b - 1]) b++
        editor.mark(Array.from({length: Math.min(2000, Math.max(1, lines.length-a-b))}, (_, i) => a+i+1))
      }
    } else {
      editor.hide()
      asset.show(path, content)
      saved = ''
    }
    current = path
    sourceTools.hidden = save.disabled = edit.hidden
    enlarge(code.classList.contains('wide'))
    if (!fileTabs.includes(path)) fileTabs.push(path)
    drawTabs()
    state(edit.hidden ? '只读预览' : '已保存')
  }
  function clearConflict() {
    if (savedDraft) backup.clear(savedDraft)
    conflict = undefined
    banner.hidden = true
    savedDraft = ''
  }
  // Poll the disk head, including changes from Orca, the terminal or another
  // browser tab. Never commit a response that lost a race with a local save.
  async function pull() {
    if (disposed || mutating || saving || build.busy()) return
    const revision = project().revision, seq = ticket
    const obsolete = () => disposed || mutating || saving || build.busy() ||
      revision !== project().revision || seq !== ticket
    const next = await api<Tree>(url + '/sync?revision=' + encodeURIComponent(revision), undefined, 'GET', life.signal)
    if (obsolete()) return
    const wasActive = data.taskActive
    if (revision !== next.project.revision) {
      const find = (tree: Tree, path: string) => tree.files.find(f => f.path === path && f.kind === 'file')
      const old = find(data, current), entry = find(next, current)
      const changed = !entry || !old?.hash || old.hash !== entry.hash
      const nextPath = entry ? current : next.project.main
      const incoming = changed && nextPath && find(next, nextPath) ? await readFile(nextPath) : undefined
      if (obsolete()) return
      data = next
      if (changed && pending && (!entry || incoming !== saved || conflict)) {
        clearTimeout(saveTimer)
        conflict = {disk: entry && typeof incoming === 'string' ? incoming : undefined}
        preserve()
        warning.textContent = current + (entry ? ' 已被修改。' : ' 已被删除。') + '你的草稿已保留，自动保存已暂停。'
        banner.hidden = false
        state('有冲突', true)
      } else {
        fileTabs = fileTabs.filter(has)
        if (!entry && incoming === undefined) showEmpty()
        else if (changed && incoming !== undefined && !pending && (incoming !== saved || nextPath !== current)) {
          display(nextPath, incoming, nextPath === current)
          updateLock()
        } else drawTabs()
      }
      root.querySelector('.ww-tree')?.dispatchEvent(new Event('files-updated'))
      updateReferences()
    } else data.taskActive = next.taskActive
    if (revision !== project().revision || wasActive !== data.taskActive) assistant.refreshActions()
    recovery.hidden = !next.taskUncertain
    rebuild.disabled = assistantBusy || !!data.taskActive
    build.lock(assistantBusy || !!data.taskActive)
    resolve.disabled = assistantBusy || !!data.taskActive
    if (next.buildKey !== undefined && next.buildKey !== buildKey) await build.latest()
    if (wasActive && !data.taskActive && pending && !assistantBusy && !conflict) await flush()
  }
  async function synchronize(force = false) {
    if (syncing && !force) return
    while (syncing) await syncing.catch(() => {})
    syncing = pull()
    try {
      await syncing
      syncError = ''
    } finally {
      syncing = undefined
    }
  }
  function poll() {
    if (disposed || document.hidden || !root.getClientRects().length) return
    synchronize().catch(error => {
      if (!disposed && syncError !== error.message) {
        syncError = error.message
        notify('暂时无法同步项目，将自动重试。' + syncError)
      }
    })
  }
  const pollTimer = window.setInterval(poll, 1300)
  document.addEventListener('visibilitychange', poll, {signal:life.signal})
  async function open(path: string, line?: number, column?: number) {
    if (mutating) throw Error('正在写入，请稍后切换文件。')
    mutating = true
    updateLock()
    try {
      await flush()
      const reveal = !!current || !!line
      await load(path)
      if (disposed) return
      if (reveal) revealSource()
      if (line && !edit.hidden) requestAnimationFrame(() => {
        if (!disposed && current === path) editor.jump(line, column)
      })
    } finally {
      mutating = false
      if (!disposed) updateLock()
    }
  }
  async function reload(preferred?: string) {
    const result = await api<Tree>(url + '/files')
    data = result
    fileTabs = fileTabs.filter(has)
    const next =
      [preferred, current, project().main].find((path): path is string => !!path && has(path)) || project().main
    await load(next, true)
    assistant.refreshActions()
    root.querySelector('.ww-tree')?.dispatchEvent(new Event('files-updated'))
    updateReferences()
  }
  async function modify(operation: (p: Project) => Promise<Project>, preferred?: string) {
    if (mutating || assistantBusy || data.taskActive) throw Error('项目正在写入，请稍后重试。')
    mutating = true
    updateLock()
    try {
      await flush()
      const result = await operation(project())
      data.project = result
      await reload(preferred)
      build.schedule()
    } finally {
      mutating = false
      if (!disposed) updateLock()
    }
  }
  async function refresh() {
    if (mutating || assistantBusy) return
    mutating = true
    updateLock()
    try {
      if (pending && !(await ask('重新加载项目', null, '当前有未保存的更改，确认放弃这些更改？', '重新加载')))
        return
      clearTimeout(saveTimer)
      if (saving) await saving
      await reload()
      pending = false
      clearConflict()
      await build.latest()
    } finally {
      mutating = false
      if (!disposed) updateLock()
    }
  }
  editor.lock(true)
  build.lock(!!data.taskActive)
  fileTabs = fileTabs.filter(has)
  const initialFile = get<string>(id + '.path', '')
  run(async () => {
    const draft = backup.read()
    await open(draft && has(draft.path) ? draft.path : has(initialFile) ? initialFile : project().main)
    if (!disposed && !edit.hidden)
      backup.recover(current, saved, project().revision, (text) => {
        if (
          mutating ||
          assistantBusy ||
          pending ||
          editor.value() !== saved ||
          current !== draft?.path ||
          project().revision !== draft.revision
        ) {
          throw Error('文件已发生变化，请下载草稿并手动合并。')
        }
        savedDraft = draft.key
        editor.restore(text)
      })
  })
  updateReferences()
  window.addEventListener(
    'pagehide',
    () => {
      editor.remember()
      preserve()
      run(flush)
    },
    { signal: life.signal },
  )
  return {
    root,
    project,
    flush,
    busy: () => assistant.busy() || mutating || build.busy(),
    queued: assistant.queued,
    hasDraft: assistant.hasDraft,
    reconnect() {
      assistant.reconnect()
      run(() => synchronize(true))
    },
    dirty: () => pending || !!saving || assistant.queued() > 0,
    destroy() {
      disposed = true
      clearInterval(pollTimer)
      clearTimeout(saveTimer)
      life.abort()
      if (pending) {
        preserve()
        void flush().catch(notify)
      }
      preview.destroy()
      assistant.destroy()
      build.destroy()
      asset.clear()
      editor.destroy()
      root.remove()
    },
  }
}
