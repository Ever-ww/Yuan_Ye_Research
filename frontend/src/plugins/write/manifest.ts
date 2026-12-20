import type { PluginManifest } from '../contract'
import icon from './icon.svg?url'
import { guide } from './guide'

export default {
  id: 'write',
  name: 'Write',
  icon,
  order: 30,
  status: 'available',
  backend: 'local',
  guide,
  load: () => import('./panel'),
  settings: { title: 'Write', load: () => import('./settings') },
} satisfies PluginManifest
