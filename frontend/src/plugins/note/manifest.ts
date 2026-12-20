import type { PluginManifest } from '../contract'
import icon from './icon.svg?url'
import { guide } from './guide'

export default {
  id: 'note',
  name: 'Note',
  icon,
  order: 40,
  status: 'available',
  backend: 'local',
  guide,
  load: () => import('./panel'),
  loadManager: () => import('./manager'),
  settings: { title: 'Note', preferWhenActive: true, load: () => import('./settings') },
} satisfies PluginManifest
