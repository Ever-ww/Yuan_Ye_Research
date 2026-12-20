import logoUrl from '../assets/yy-logo.png'
import type { AvailablePlugin, PluginLifecycle } from '../plugins/contract'
import { mountPanel } from './mount'
import { createSettings } from './settings'

export interface PluginControls {
  item: HTMLElement
  manager: PluginLifecycle
  button: HTMLButtonElement
  toggle: HTMLButtonElement
  setEnabled(enabled: boolean): void
}

export function createShellView(app: HTMLElement, hasPlugins: boolean) {
  app.innerHTML = `
    <div class="yy-shell">
      <aside class="mode-rail" aria-label="YY">
        <img class="yy-logo" alt="YY" />
        <nav class="mode-list" data-guide="shell-nav" aria-label="工作模式"></nav>
        <div class="rail-actions">
          <button type="button" class="mode-button plugins-button" aria-label="插件管理" title="插件管理"
                  aria-haspopup="dialog" aria-controls="plugin-manager">
            <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                 stroke-width="1.6" stroke-linejoin="round" aria-hidden="true">
              <path d="M4.5 5H8V3.75a2.25 2.25 0 0 1 4.5 0V5H16a2 2 0 0 1 2 2v3.5h1.25a2.25 2.25 0 0 1 0 4.5H18v4a2 2 0 0 1-2 2h-3.5v-1.25a2.25 2.25 0 0 0-4.5 0V21H4.5a2 2 0 0 1-2-2v-4h1.25a2.25 2.25 0 0 0 0-4.5H2.5V7a2 2 0 0 1 2-2Z"/>
            </svg>
            <span class="mode-label">插件</span>
          </button>
        </div>
      </aside>
      <main class="workspace" aria-label="工作区">
        <section class="empty-state" hidden>
          ${hasPlugins
            ? '<h1>暂无启用的插件</h1><button type="button" class="empty-action">打开插件管理</button>'
            : '<h1>暂无可用插件</h1><p>添加插件并重新构建工作台后，即可在左侧打开。</p>'}
        </section>
      </main>
    </div>
    <dialog class="plugin-manager" id="plugin-manager" aria-labelledby="manager-title">
      <header class="manager-header">
        <h2 class="manager-title" id="manager-title">插件管理</h2>
        <button type="button" class="manager-close" aria-label="关闭插件管理">×</button>
      </header>
      <ul class="plugin-list"></ul>
    </dialog>
  `
  app.querySelector<HTMLImageElement>('.yy-logo')!.src = logoUrl
  const workspace = app.querySelector<HTMLElement>('.workspace')!
  const emptyState = app.querySelector<HTMLElement>('.empty-state')!
  const nav = app.querySelector<HTMLElement>('.mode-list')!
  const settings = createSettings(app.querySelector<HTMLElement>('.rail-actions')!, app)
  const manager = app.querySelector<HTMLDialogElement>('.plugin-manager')!
  const list = manager.querySelector<HTMLUListElement>('.plugin-list')!
  const managerButton = app.querySelector<HTMLButtonElement>('.plugins-button')!
  managerButton.dataset.guide = 'shell-plugins'
  managerButton.hidden = !hasPlugins
  managerButton.setAttribute('aria-expanded', 'false')
  const sections: Array<() => () => void> = []
  let disposers: Array<() => void> = []

  function openManager() {
    const offset = window.innerHeight - managerButton.getBoundingClientRect().bottom
    manager.style.setProperty('--manager-bottom', Math.max(8, offset) + 'px')
    manager.showModal()
    managerButton.setAttribute('aria-expanded', 'true')
    if (!disposers.length) disposers = sections.map(mount => mount())
  }

  managerButton.addEventListener('click', openManager)
  manager.addEventListener('close', () => {
    if (manager.open) return
    managerButton.setAttribute('aria-expanded', 'false')
    for (const dispose of disposers) dispose()
    disposers = []
  })
  app.querySelector('.empty-action')?.addEventListener('click', openManager)
  manager.querySelector('.manager-close')!.addEventListener('click', () => manager.close())
  manager.addEventListener('click', (event) => {
    if (event.target !== manager) return
    const bounds = manager.getBoundingClientRect()
    if (event.clientX < bounds.left || event.clientX > bounds.right ||
        event.clientY < bounds.top || event.clientY > bounds.bottom) manager.close()
  })

  return {
    workspace,
    openManager,
    onManage(mount: () => () => void) { sections.push(mount) },
    restoreSettings: settings.restore,
    addSettings: settings.add,
    showEmptyState(empty: boolean) {
      emptyState.hidden = !empty
      nav.hidden = empty
    },
    addPlugin(manifest: AvailablePlugin) {
      const item = document.createElement('li')
      const controls = makeControls(manifest, nav, item)
      if (manifest.settings) settings.add({ ...manifest.settings, id: manifest.id })
      const load = manifest.loadManager
      if (load) {
        const slot = document.createElement('div')
        item.append(slot)
        sections.push(() => mountPanel(slot, manifest.name, load, undefined, controls.manager))
      }
      list.append(item)
      return controls
    },
  }
}

function icon(manifest: AvailablePlugin) {
  const image = document.createElement('img')
  image.className = 'mode-icon'
  image.src = manifest.icon
  image.alt = ''
  image.draggable = false
  return image
}

function makeControls(manifest: AvailablePlugin, nav: HTMLElement, item: HTMLLIElement): PluginControls {
  const button = document.createElement('button')
  button.className = 'mode-button'
  button.type = 'button'
  button.dataset.plugin = manifest.id
  button.title = manifest.name
  const label = document.createElement('span')
  label.className = 'mode-label'
  label.textContent = manifest.name
  button.append(icon(manifest), label)
  nav.append(button)

  const row = document.createElement('div')
  row.className = 'plugin-row'
  const info = document.createElement('div')
  info.className = 'plugin-info'
  const name = document.createElement('span')
  name.className = 'plugin-name'
  name.textContent = manifest.name
  const status = document.createElement('span')
  status.className = 'plugin-status'
  info.append(name, status)
  row.append(icon(manifest), info)
  item.append(row)

  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'plugin-toggle'
  toggle.setAttribute('role', 'switch')
  toggle.setAttribute('aria-label', manifest.name)
  const thumb = document.createElement('span')
  thumb.className = 'switch-thumb'
  toggle.append(thumb)
  row.append(toggle)
  return {
    item,
    manager: {},
    button,
    toggle,
    setEnabled(enabled) {
      button.hidden = !enabled
      status.textContent = enabled ? '已启用' : '已停用'
      toggle.setAttribute('aria-checked', String(enabled))
    },
  }
}
