import { FolderClosed, Plus, X, FileText } from 'lucide'
import type { PluginLifecycle } from '../contract'
import { div, button, api, ask, notify, run, set, get, type Project } from './ui'
import { createLibrary } from './library'
import { clearSample, openSample } from './guide'
import type { Session } from './session'
import './write.css'

export function mount(container: HTMLElement, lifecycle?: PluginLifecycle) {
  const tabs = div('ww-tabs'),
    views = div('ww-views'),
    root = div('ww ww-root', tabs, views)
  container.append(root)
  const sheet = div('ww-library')
  tabs.addEventListener('click', () => clearSample(views))
  views.append(sheet)
  const opened = new Map<string, Session>()
  const loading = new Set<string>()
  if (lifecycle) {
    lifecycle.canUnload = () => ![...opened.values()].some(tab => tab.dirty() || tab.busy() || tab.hasDraft())
    lifecycle.prepare = async action => {
      const tabs = [...opened.values()]
      if (loading.size || tabs.some(tab => tab.busy())) throw Error('请等待项目加载、编译或小编任务结束。')
      if (action === 'disable' && tabs.some(tab => tab.hasDraft())) {
        throw Error('小编有未发送的内容。请先处理草稿和队列，或用「停止」保留当前页面。')
      }
      for (const tab of tabs) await tab.flush()
      clearSample(views)
    }
    lifecycle.resumed = () => {
      run(library.load)
      for (const tab of opened.values()) tab.reconnect()
    }
  }
  let active = ''
  const library = createLibrary(sheet, open, opened, async () => {
    await openSample(root)
    root.dispatchEvent(new CustomEvent('write:sample-opened', { bubbles: true }))
  })
  const activate = (id: string) => {
    active = id
    sheet.hidden = !!id
    const home = button(
      '项目库',
      FolderClosed,
      () => {
        activate('')
        return library.load()
      },
      true,
    )
    home.dataset.guide = 'write-library'
    home.classList.toggle('active', !id)
    tabs.replaceChildren(home)
    for (const [key, tab] of opened) {
      tab.root.hidden = key !== id
      const item = div(
        'ww-tab',
        button(tab.project().name, FileText, () => activate(key), true),
        button('关闭 ' + tab.project().name, X, async () => {
          await tab.flush()
          if (tab.busy()) throw new Error('请先等待当前任务完成或停止生成。')
          if (tab.hasDraft() && !await ask('关闭项目', null,
            '本项目还有未发送的内容。关闭后将丢弃项目内所有对话的草稿、引用和排队要求。', '丢弃并关闭')) return
          tab.destroy()
          opened.delete(key)
          activate(active === key ? ([...opened.keys()].at(-1) ?? '') : active)
          if (!active) await library.load()
        }),
      )
      item.classList.toggle('active', key === active)
      tabs.append(item)
    }
    tabs.append(button('新建项目', Plus, library.create))
    tabs.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    set('tabs', [...opened.keys()])
    set('active', id)
  }
  async function open(project: Project) {
    if (opened.has(project.id)) return activate(project.id)
    if (loading.has(project.id)) return
    loading.add(project.id)
    try {
      const [mod, initial] = await Promise.all([
        import('./session'),
        api<import('./session').Tree>('/projects/' + project.id + '/files'),
      ])
      if (!root.isConnected) return
      const session = mod.createSession(initial)
      views.append(session.root)
      opened.set(project.id, session)
      activate(project.id)
    } finally {
      loading.delete(project.id)
    }
  }
  run(async () => {
    const saved = get<string[]>('tabs', []),
      preferred = get('active', '')
    const list = await library.load()
    if (!root.isConnected) return
    for (const id of saved) {
      const p = list.find((p) => p.id === id && !p.deleted && p.kind === 'project')
      if (!p || p.recoveryPending) continue
      // A single unreadable project must not prevent restoring later tabs.
      try { await open(p) } catch (error) {
        if (!root.isConnected) return
        notify('未能打开「' + p.name + '」。' + (error instanceof Error ? error.message : '请在项目库中重试。'))
      }
    }
    activate(opened.has(preferred) ? preferred : '')
  })
  const initialHome = button('项目库', FolderClosed, () => library.load(), true, 'active')
  initialHome.dataset.guide = 'write-library'
  tabs.append(initialHome, button('新建项目', Plus, library.create))
  const leave = (ev: BeforeUnloadEvent) => {
    if ([...opened.values()].some((s) => s.dirty() || s.busy() || s.hasDraft())) {
      ev.preventDefault()
      ev.returnValue = true
    }
  }
  window.addEventListener('beforeunload', leave)
  return () => {
    window.removeEventListener('beforeunload', leave)
    clearSample(views)
    for (const s of opened.values()) s.destroy()
    root.remove()
  }
}
