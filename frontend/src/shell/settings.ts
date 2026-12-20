import type { PluginPanel } from '../plugins/contract'
import { mountPanel } from './mount'
import './settings.css'

const restoreKey = 'yy.settings.reopen'

export function createSettings(rail: HTMLElement, app: HTMLElement) {
  const button = document.createElement('button')
  button.className = 'mode-button settings-button'
  button.dataset.guide = 'shell-settings'
  button.type = 'button'
  button.hidden = true
  button.setAttribute('aria-haspopup', 'dialog')
  button.setAttribute('aria-controls', 'yy-settings')
  button.setAttribute('aria-expanded', 'false')
  button.innerHTML = `
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         stroke-width="1.6" stroke-linejoin="round" aria-hidden="true">
      <path d="m9.6 2-.7 2.6L7 5.7l-2.6-.6-2.3 4 1.9 2v2l-1.9 1.8 2.3 4 2.6-.6 1.9 1.1.7 2.6h4.8l.7-2.6 1.9-1.1 2.6.6 2.3-4-1.9-1.8v-2l1.9-2-2.3-4-2.6.6-1.9-1.1-.7-2.6Z"/>
      <circle cx="12" cy="12" r="3.6"/>
    </svg>
    <span class="mode-label">设置</span>`
  rail.append(button)
  const dialog = document.createElement('dialog')
  dialog.id = 'yy-settings'
  dialog.setAttribute('aria-labelledby', 'yy-settings-title yy-settings-page')
  dialog.innerHTML = `
    <header class="settings-header">
      <h2 id="yy-settings-title">YY 设置</h2>
      <span aria-hidden="true">/</span>
      <strong id="yy-settings-page"></strong>
      <select aria-label="选择设置页面" hidden></select>
      <button type="button" class="manager-close" aria-label="关闭设置">×</button>
    </header>
    <div class="settings-content"></div>`
  app.append(dialog)
  const title = dialog.querySelector<HTMLElement>('strong')!
  const selector = dialog.querySelector('select')!
  const content = dialog.querySelector<HTMLElement>('.settings-content')!
  const pages: Array<{ id: string; title: string; preferWhenActive?: boolean; load(): Promise<PluginPanel> }> = []
  let dispose: (() => void) | undefined
  function render(section = '') {
    dispose?.()
    const page = pages[selector.selectedIndex]
    title.textContent = page.title
    content.dataset.section = section
    content.scrollTop = 0
    dispose = mountPanel(content, page.title, page.load, () => {
      try {
        sessionStorage.setItem(restoreKey, JSON.stringify({ id: page.id, section }))
      } catch {
        // A blocked storage area must not prevent a user-requested refresh.
      }
    })
  }
  function open(section = '') {
    render(section)
    dialog.showModal()
    button.setAttribute('aria-expanded', 'true')
  }
  selector.addEventListener('change', () => render())
  button.addEventListener('click', () => {
    const active = app.querySelector<HTMLElement>('nav [data-plugin][aria-current="page"]')?.dataset.plugin
    const index = pages.findIndex(page => page.preferWhenActive && page.id === active)
    if (index >= 0) selector.selectedIndex = index
    open()
  })
  function openPage(detail: { id: string; section?: string }) {
    const index = pages.findIndex(page => page.id === detail?.id)
    if (index < 0 || dialog.open) return
    selector.selectedIndex = index
    open(typeof detail.section === 'string' ? detail.section : '')
  }
  app.addEventListener('yy:open-settings', event => openPage((event as CustomEvent).detail))
  dialog.querySelector('button')!.addEventListener('click', () => dialog.close())
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return
    const r = dialog.getBoundingClientRect()
    if (event.clientX < r.left || event.clientX > r.right ||
        event.clientY < r.top || event.clientY > r.bottom) dialog.close()
  })
  dialog.addEventListener('close', () => {
    if (dialog.open) return
    button.setAttribute('aria-expanded', 'false')
    dispose?.()
    dispose = undefined
  })
  return {
    restore() {
      try {
        const saved = sessionStorage.getItem(restoreKey)
        if (!saved) return
        sessionStorage.removeItem(restoreKey)
        openPage(JSON.parse(saved))
      } catch {
        // Ignore inaccessible or invalid state left by an older build.
      }
    },
    add(page: typeof pages[number]) {
      pages.push(page)
      selector.add(new Option(page.title))
      title.hidden = pages.length > 1
      selector.hidden = !title.hidden
      button.hidden = false
    },
  }
}
