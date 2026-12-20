import type { PluginManifest } from '../contract'
import icon from './icon.svg?url'
import { readGuide } from './guide'

const loadSettings = () => import('./settings')

export default {
  id: 'read',
  name: 'Read',
  icon,
  order: 20,
  status: 'available',
  backend: 'local',
  guide: readGuide,
  async preload(signal) {
    // Keep the UI available across an in-place update. Settings data is read only on mount.
    if (import.meta.env.PROD && !signal.aborted) void loadSettings().catch(() => {})
    void import('./xiaoshi').then(({ watchXiaoshi }) => {
      if (!signal.aborted) watchXiaoshi(signal)
    }).catch(() => {})
    const { catalog } = await import('./api')
    if (!signal.aborted) await catalog.start(signal)
  },
  load: () => import('./panel'),
  settings: { title: 'Read', load: loadSettings },
} satisfies PluginManifest
