import type { PluginManifest } from '../contract'
import icon from './icon.svg?url'
import { guide } from './guide'

export default {
  id: 'agent',
  name: 'Agent',
  reselectHint: 'Agent · 再次点击返回本机连接页',
  icon,
  order: 10,
  guide,
  defaultOnStart: true,
  status: 'available',
  load: () => import('./panel'),
  loadManager: () => import('./manager'),
  settings: { title: 'Agent', load: () => import('./settings') },
} satisfies PluginManifest
