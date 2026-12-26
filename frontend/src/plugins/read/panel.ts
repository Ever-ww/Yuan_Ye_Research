import { BookOpen, FileText, Languages, Plus, X, createElement, type IconNode } from 'lucide'
import { api, catalog, type Item } from './api'
import type { PluginLifecycle } from '../contract'
import { liveQuestions, refreshLive } from './orca-live'
import { createLibrary } from './library'
import { createReader } from './reader'
import { createTranslation } from './translation'
import { bindReadGuide } from './guide'
import './panel.css'

interface Tab {
  id: string
  group: HTMLElement
  button: HTMLButtonElement
  page: HTMLElement
  paused: boolean
  previewToggle?: HTMLButtonElement
  cancelPendingSelection?(): void
  rename(name: string): void
  destroy(): void
}

function icon(node: IconNode) {
  return createElement(node, { width: 17, height: 17, 'stroke-width': 1.65, 'aria-hidden': 'true' })
}

export function mount(container: HTMLElement, lifecycle?: PluginLifecycle) {
  if (lifecycle) lifecycle.resumed = () => {
    void library.refresh()
    catalog.refreshIfStale(true)
    void refreshLive()
    void liveQuestions.refreshLive()
  }
  const lifetime = new AbortController()
  const { signal } = lifetime
  const root = document.createElement('div')
  root.className = 'read-workspace'
  // Returning from Agent can change Orca availability. Changing paper tabs cannot.
  const visibility = new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting && !signal.aborted) catalog.refreshIfStale()
  })
  visibility.observe(root)
  signal.addEventListener('abort', () => visibility.disconnect(), { once: true })
  root.innerHTML = `
    <div class="read-strip">
      <div role="tablist" aria-label="阅读标签" class="read-tabs"></div>
      <button class="read-add" aria-label="打开文献" title="打开文献" aria-expanded="false" aria-haspopup="dialog"></button>
      <button class="read-resume" aria-label="展开划词翻译" title="展开划词翻译" hidden></button>
    </div>
    <div class="read-chooser" hidden role="dialog" aria-label="选择文献">
      <input type="search" aria-label="查找要打开的论文" placeholder="搜索文献库中的 PDF">
      <div></div>
    </div>
    <div class="read-pages"></div>`
  container.append(root)
  const bar = root.querySelector<HTMLElement>('.read-tabs')!
  bar.dataset.guide = 'read-tabs'
  const add = root.querySelector<HTMLButtonElement>('.read-add')!
  add.dataset.guide = 'read-open'
  add.append(icon(Plus))
  const resume = root.querySelector<HTMLButtonElement>('.read-resume')!
  resume.dataset.guide = 'read-translation-toggle'
  resume.append(icon(Languages))
  const chooser = root.querySelector<HTMLElement>('.read-chooser')!
  chooser.dataset.guide = 'read-chooser'
  const search = chooser.querySelector('input')!
  const options = chooser.querySelector('div')!
  const pages = root.querySelector<HTMLElement>('.read-pages')!
  const tabs: Tab[] = []
  let example: Tab | undefined
  let pauseGuide: (() => void) | undefined
  let active: Tab
  let items: Item[] = []
  const narrow = window.matchMedia('(max-width: 840px)')

  function dismiss() {
    chooser.hidden = true
    add.setAttribute('aria-expanded', 'false')
  }

  function select(tab: Tab, focus = true) {
    // Manual navigation out of practice wins over the captured return tab.
    if (focus && tab !== active && tab !== example) pauseGuide?.()
    dismiss()
    if (active !== tab) active?.cancelPendingSelection?.()
    active = tab
    for (const t of tabs) {
      const selected = tab === t
      t.button.tabIndex = selected ? 0 : -1
      t.button.setAttribute('aria-selected', String(selected))
      t.group.classList.toggle('current', selected)
      t.page.hidden = !selected
    }
    resume.hidden = !tab.page.classList.contains('translation-closed')
    if (focus) tab.button.focus({ preventScroll: true })
    tab.group.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }

  function close(tab: Tab) {
    if (tab === example && pauseGuide) return pauseGuide()
    const i = tabs.indexOf(tab)
    if (i < 1) return
    tabs.splice(i, 1)
    tab.destroy()
    tab.page.remove()
    tab.group.remove()
    if (active === tab) select(tabs[i] ?? tabs[i - 1])
  }

  function makeTab(id: string, name: string): Tab {
    const group = document.createElement('div')
    group.className = 'read-tab'
    const button = document.createElement('button')
    button.setAttribute('role', 'tab')
    button.id = 'read-tab-' + id
    const label = document.createElement('span')
    button.append(icon(id ? FileText : BookOpen), label)
    group.append(button)
    const page = document.createElement('div')
    page.className = id ? 'read-paper' : 'read-library'
    page.id = 'read-page-' + id
    page.setAttribute('role', 'tabpanel')
    page.setAttribute('aria-labelledby', button.id)
    button.setAttribute('aria-controls', page.id)
    const remove = document.createElement('button')
    const tab: Tab = {
      id, group, button, page, paused: false, destroy() {},
      rename(value) {
        label.textContent = button.title = value
        remove.setAttribute('aria-label', '关闭 ' + value)
      },
    }
    tab.rename(name)
    button.onclick = () => select(tab)
    if (id) {
      remove.className = 'read-remove'
      remove.title = '关闭标签'
      remove.append(icon(X))
      remove.onclick = () => close(tab)
      group.append(remove)
      group.onauxclick = event => { if (event.button === 1) close(tab) }
    }
    tabs.push(tab)
    bar.append(group)
    pages.append(page)
    return tab
  }

  function sync(all: Item[]) {
    if (signal.aborted) return
    items = all.filter(item => !item.deleted)
    const index = new Map(items.map(item => [item.id, item]))
    for (const tab of tabs.slice(1)) {
      if (tab === example) continue
      const item = index.get(tab.id)
      if (item) tab.rename(item.name)
      else close(tab)
    }
    if (!chooser.hidden) listOptions()
  }

  const home = makeTab('', '文献库')
  home.button.dataset.guide = 'read-home'
  select(home, false)
  const library = createLibrary(home.page, open, sync)
  home.destroy = library.destroy
  bindReadGuide(bar, signal, {
    clear() { pauseGuide?.() },
    begin(pause) {
      const previous = active
      pauseGuide = pause
      let reader: ReturnType<typeof import('./sample-paper').mountSample> | undefined
      function leaveExample(tab: Tab) {
        // Select before closing so the adjacent document never receives focus.
        select(tab, false)
        const temporary = example
        example = undefined
        reader = undefined
        if (temporary) close(temporary)
      }
      return {
        async show(step, turn) {
          if (step === 'import') return leaveExample(home)
          if (!reader || !example) {
            const { mountSample } = await import('./sample-paper')
            turn.throwIfAborted()
            signal.throwIfAborted()
            example = makeTab('yy-sample', '示例论文.pdf')
            example.group.dataset.guide = 'read-example-tab'
            reader = mountSample(example.page)
            example.destroy = reader.destroy
            example.cancelPendingSelection = reader.cancelPendingSelection
          }
          select(example, false)
          try {
            await reader.show(step, turn)
          } catch (error) {
            if (!turn.aborted && !signal.aborted) leaveExample(home)
            throw error
          }
        },
        dispose() {
          pauseGuide = undefined
          if (!signal.aborted) leaveExample(tabs.includes(previous) ? previous : home)
        },
      }
    },
  })

  function showTranslation(tab: Tab, show: boolean, preview = false) {
    tab.page.classList.toggle('translation-closed', !show)
    tab.page.classList.toggle('translation-preview', preview)
    if (tab.previewToggle) {
      tab.previewToggle.hidden = !narrow.matches
      tab.previewToggle.textContent = preview ? '展开面板' : '预览译文'
      tab.previewToggle.setAttribute('aria-expanded', String(!preview))
    }
    if (active === tab) resume.hidden = show
  }
  resume.onclick = () => { active.paused = false; showTranslation(active, true) }
  narrow.addEventListener('change', () => {
    for (const tab of tabs.slice(1)) if (tab !== example) showTranslation(tab, !tab.paused && !narrow.matches)
  }, { signal })

  function open(item: Item) {
    if (item.kind !== 'pdf' || item.deleted || signal.aborted) return
    let tab = tabs.find(t => t.id === item.id)
    if (!tab) {
      const current = makeTab(item.id, item.name)
      tab = current
      const pdf = document.createElement('div')
      pdf.className = 'read-pdf'
      const aside = document.createElement('aside')
      aside.className = 'read-translation'
      aside.dataset.guide = 'read-translation'
      aside.setAttribute('aria-label', '划词翻译')
      tab.page.append(pdf, aside)
      const translation = createTranslation(aside, item.id, () => {
        current.paused = true
        current.cancelPendingSelection?.()
        showTranslation(current, false)
      })
      // On a phone, keep automatic translations and their consent prompt in
      // the same panel, below the PDF. Only an explicit action covers the page.
      const toggle = current.previewToggle = document.createElement('button')
      toggle.type = 'button'
      toggle.className = 'rt-preview-toggle'
      toggle.dataset.guide = 'read-expand'
      toggle.onclick = () => showTranslation(current, true, !current.page.classList.contains('translation-preview'))
      aside.querySelector('.rt-title')!.after(toggle)
      showTranslation(current, !narrow.matches)
      const reader = createReader(pdf, item, (text, page) => {
        if (current !== active || current.paused) return
        if (translation.receive(text, page) && narrow.matches) showTranslation(current, true, true)
      }, () => { if (!signal.aborted) void library.refresh() })
      current.cancelPendingSelection = reader.cancelPendingSelection
      current.destroy = () => {
        // Unloading the entire plugin already stopped the worker and cleared its cache.
        translation.destroy({ closeContext: !signal.aborted })
        reader.destroy()
      }
    }
    select(tab)
    root.dispatchEvent(new CustomEvent('read:paper-opened', {bubbles:true}))
    void api.patch(item.id, { recent: true }, signal).then(() => {
      if (!signal.aborted) return library.refresh()
    }).catch(() => { /* A failed history update must never block reading. */ })
  }

  bar.onkeydown = event => {
    const i = tabs.findIndex(t => t.button === event.target)
    if (i < 0) return
    const targets: Record<string, number> = {
      ArrowLeft: (i + tabs.length - 1) % tabs.length, ArrowRight: (i + 1) % tabs.length,
      Home: 0, End: tabs.length - 1,
    }
    if (event.key === 'Delete') close(tabs[i])
    else if (Object.hasOwn(targets, event.key)) select(tabs[targets[event.key]])
    else return
    event.preventDefault()
  }
  function listOptions() {
    const q = search.value.trim().toLowerCase()
    const files = items.filter(i => i.kind === 'pdf' && i.name.toLowerCase().includes(q))
    options.replaceChildren()
    if (!files.length) options.textContent = q ? '未找到匹配的文献' : '请先在文献库上传 PDF'
    const folders = new Map(items.filter(i => i.kind === 'folder').map(i => [i.id, i]))
    for (const file of files) {
      const button = document.createElement('button')
      const title = document.createElement('span')
      title.textContent = file.name
      const path = document.createElement('small')
      let folder = file.parentId && folders.get(file.parentId)
      const names = []
      while (folder) {
        names.unshift(folder.name)
        folder = folder.parentId && folders.get(folder.parentId)
      }
      path.textContent = ['文献库', ...names].join(' / ')
      button.append(icon(FileText), title, path)
      button.onclick = () => open(file)
      options.append(button)
    }
  }
  add.onclick = () => {
    if (!chooser.hidden) return dismiss()
    chooser.hidden = false
    add.setAttribute('aria-expanded', 'true')
    chooser.style.left = Math.max(6, Math.min(add.offsetLeft, root.clientWidth - chooser.offsetWidth - 6)) + 'px'
    search.value = ''
    listOptions()
    search.focus()
  }
  search.oninput = listOptions
  chooser.onkeydown = event => {
    const choices = [search, ...options.querySelectorAll('button')]
    const index = choices.findIndex(node => node === event.target)
    if (event.key === 'Enter' && !index) choices[1]?.click()
    else if (event.key === 'ArrowDown') choices[(index + 1) % choices.length].focus()
    else if (event.key === 'ArrowUp') choices[(index + choices.length - 1) % choices.length].focus()
    else if (event.key === 'Escape') { dismiss(); add.focus() }
    else return
    event.preventDefault()
  }
  document.addEventListener('pointerdown', event => {
    if (!chooser.hidden && !chooser.contains(event.target as Node) && !add.contains(event.target as Node)) dismiss()
  }, { signal })
  return () => {
    lifetime.abort()
    for (const tab of tabs) tab.destroy()
    root.remove()
  }
}
