import type { TourGuide } from '../shared/tour'

export interface PluginLifecycle {
  // Explicit second click on the current navigation item, never a programmatic activation.
  reselect?(): void
  prepare?(action: 'stop' | 'restart' | 'disable'): Promise<void>
  // Another tab can disable this plugin while this panel still has edits.
  canUnload?(): boolean
  resumed?(): void
  // Shared services can handle their own activation/confirmation policy.
  toggle?(enable: boolean, commit: () => void): void
}

export interface PluginPanel {
  mount(container: HTMLElement, lifecycle?: PluginLifecycle): () => void
}

// Optional integrations must respect a plugin disabled in this browser, even
// on a fresh YY host where the worker still reports "idle".
export function disabledPlugins(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem('yy.plugins.disabled.v1') ?? '[]')
    if (Array.isArray(saved)) return new Set(saved.filter((id) => typeof id === 'string'))
  } catch { /* Storage is optional. */ }
  return new Set()
}

export const isPluginEnabled = (id:string) => !disabledPlugins().has(id)

// A plugin can ask the shell to reveal one section of its settings page.
export function openPluginSettings(from: HTMLElement, id: string, section: string) {
  from.dispatchEvent(new CustomEvent('yy:open-settings', { bubbles: true, detail: { id, section } }))
}

// Let the shell activate an enabled plugin without reloading other editors.
export function openPlugin(from: HTMLElement, id: string) {
  from.dispatchEvent(new CustomEvent('yy:open-plugin', { bubbles: true, detail: { id } }))
}

interface PluginDetails {
  id: string
  name: string
  reselectHint?: string
  icon: string
  order: number
  defaultOnStart?: boolean
}

export interface AvailablePlugin extends PluginDetails {
  status: 'available'
  guide?: TourGuide
  // Opt in only when this plugin owns a service of the same id.
  backend?: 'local'
  // Optional background work while enabled, independent of the visible panel.
  preload?(signal: AbortSignal): Promise<void>
  load(): Promise<PluginPanel>
  loadManager?(): Promise<PluginPanel>
  settings?: { title: string; preferWhenActive?: boolean; load(): Promise<PluginPanel> }
}

export type PluginManifest = AvailablePlugin | (PluginDetails & { status: 'planned' })
