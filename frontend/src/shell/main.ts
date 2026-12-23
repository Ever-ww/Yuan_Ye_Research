import './style.css'
import { disabledPlugins as readDisabled, type AvailablePlugin, type PluginLifecycle } from '../plugins/contract'
import { createLocalService } from './local-service'
import { plugins } from '../plugins/registry'
import { createShellView, type PluginControls } from './view'
import { mountPanel } from './mount'
import { createTours } from './tours'

const shell = createShellView(document.querySelector<HTMLDivElement>('#app')!, plugins.length > 0)

const preferenceKey = 'yy.plugins.disabled.v1'
const initialPlugin = new URLSearchParams(location.search).get('plugin')
interface PluginState {
  manifest: AvailablePlugin
  controls: PluginControls
  preload?: AbortController
  panel?: HTMLElement
  service?: ReturnType<typeof createLocalService>
  lifecycle?: PluginLifecycle
  paused?: boolean
  dispose?: () => void
}

let disabled = readDisabled()
let active: PluginState | undefined
let tours: ReturnType<typeof createTours> | undefined

function isEnabled(view: PluginState) {
  return !disabled.has(view.manifest.id)
}

const views = plugins.map(manifest => {
  const controls = shell.addPlugin(manifest)
  const view: PluginState = { manifest, controls }
  if (manifest.backend === 'local') {
    const service = view.service = createLocalService(manifest, controls.toggle, {
      enabled: () => isEnabled(view),
      enable: enabled => setEnabled(view, enabled),
      lifecycle: () => view.lifecycle,
      paused(value) {
        view.paused = value
        if (value) tours?.suspend(view.manifest.id)
        updatePreload(view)
        if (active === view) {
          showPanel(view)
          if (!value) tours?.visit()
        }
      },
    })
    shell.onManage(() => service.mount(controls.item))
  }
  controls.button.addEventListener('click', () => {
    if (active !== view) return activate(view)
    if (!view.paused) view.lifecycle?.reselect?.()
  })
  controls.toggle.addEventListener('click', () => {
    if (view.service) return view.service.toggle()
    const enable = !isEnabled(view)
    if (controls.manager.toggle) return controls.manager.toggle(enable, () => setEnabled(view, enable))
    setEnabled(view, enable)
  })
  return view
})

function unmount(view: PluginState) {
  tours?.suspend(view.manifest.id)
  view.dispose?.()
  view.dispose = undefined
  view.lifecycle = undefined
  view.service?.placeholder.remove()
  view.panel?.remove()
  view.panel = undefined
}

function activate(next?: PluginState) {
  if (next && active === next) return
  if (active) {
    tours?.suspend(active.manifest.id)
    active.controls.button.removeAttribute('aria-current')
    active.controls.button.title = active.manifest.name
    if (active.panel) active.panel.hidden = true
    active.service?.placeholder.remove()
  }
  active = next
  shell.showEmptyState(!next)
  if (!next) return
  next.controls.button.setAttribute('aria-current', 'page')
  if (next.manifest.reselectHint) next.controls.button.title = next.manifest.reselectHint
  next.controls.button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  showPanel(next)
  tours?.visit()
}

function showPanel(next: PluginState) {
  if (next.paused && next.service) {
    if (next.panel) next.panel.hidden = true
    shell.workspace.append(next.service.placeholder)
    return
  }
  next.service?.placeholder.remove()
  if (next.panel) {
    next.panel.hidden = false
    return
  }
  const panel = document.createElement('section')
  panel.className = 'plugin-panel'
  panel.dataset.plugin = next.manifest.id
  panel.setAttribute('aria-label', next.manifest.name)
  next.panel = panel
  shell.workspace.append(panel)
  next.lifecycle = {}
  next.dispose = mountPanel(panel, next.manifest.name, next.manifest.load, undefined, next.lifecycle)
}

function updatePreload(view: PluginState) {
  const enabled = isEnabled(view) && !view.paused
  if (enabled && !view.preload && view.manifest.preload) {
    view.preload = new AbortController()
    void view.manifest.preload(view.preload.signal).catch(() => {})
  } else if (!enabled && view.preload) {
    view.preload.abort()
    view.preload = undefined
  }
}

function applyPreferences(initialId?: string | null) {
  for (const view of views) {
    const enabled = isEnabled(view)
    view.controls.setEnabled(enabled)
    updatePreload(view)
    if (!enabled && view.lifecycle?.canUnload?.() !== false) unmount(view)
  }
  if (active && isEnabled(active)) return
  const requested = views.find(view => view.manifest.id === initialId)
  const preferred = active
    ? views.slice(views.indexOf(active) + 1).find(isEnabled)
    : requested && isEnabled(requested) ? requested
      : views.find(view => view.manifest.defaultOnStart && isEnabled(view))
  activate(preferred ?? views.find(isEnabled))
  if (requested && !isEnabled(requested)) shell.openManager()
}

function setEnabled(view: PluginState, enabled: boolean) {
  const id = view.manifest.id
  if (enabled) disabled.delete(id)
  else disabled.add(id)
  try {
    localStorage.setItem(preferenceKey, JSON.stringify([...disabled]))
  } catch {
    // This tab's preference remains usable when storage is blocked.
  }
  applyPreferences()
}

window.addEventListener('storage', (event) => {
  if (event.key !== preferenceKey && event.key !== null) return
  disabled = readDisabled()
  applyPreferences()
})

document.querySelector('#app')!.addEventListener('yy:open-plugin', event => {
  const view = views.find(item => item.manifest.id === (event as CustomEvent).detail?.id)
  if (!view || !(event.target instanceof HTMLElement)) return
  event.target.closest('dialog')?.close()
  if (!isEnabled(view)) return shell.openManager()
  activate(view)
})

for (const view of views) view.service?.restore()
if (views.some(view => view.manifest.guide)) {
  tours = createTours({
    enabled: () => views.filter(isEnabled).map(v => v.manifest),
    current: () => active?.manifest,
    panel: id => views.find(v => v.manifest.id === id && !v.paused)?.panel,
    activate: id => {
      const view = views.find(v => v.manifest.id === id && isEnabled(v))
      if (view) activate(view)
    },
  })
  shell.addSettings(tours.settings)
}
if (plugins.some(plugin => plugin.settings || plugin.guide)) {
  shell.addSettings({ id: '@uninstall', title: '存储与卸载', load: () => import('./uninstall') })
}
applyPreferences(initialPlugin)
shell.restoreSettings()
tours?.start()
