import type { PluginManifest } from '../contract'
import icon from './icon.svg?url'
import { guide } from './guide'

export default {
  id: 'skills', name: 'Skills', icon, order: 50, status: 'available', backend: 'local',
  guide,
  load: () => import('./panel'),
  settings: { title: 'Skills', preferWhenActive: true, load: () => import('./settings') },
} satisfies PluginManifest
