import type { AvailablePlugin, PluginManifest } from './contract'

const manifests = import.meta.glob<PluginManifest>('./*/manifest.ts', {
  import: 'default',
  eager: true,
})

// Keep templates in the source tree without reserving navigation or manager slots.
export const plugins: AvailablePlugin[] = []
for (const [path, plugin] of Object.entries(manifests)) {
  if (plugin?.status === 'planned') continue
  if (plugin?.status !== 'available' || typeof plugin.id !== 'string' ||
      path !== `./${plugin.id}/manifest.ts` || typeof plugin.load !== 'function' ||
      typeof plugin.name !== 'string' || !plugin.name.trim() || !Number.isFinite(plugin.order) ||
      typeof plugin.icon !== 'string' || !plugin.icon.trim()) {
    console.error('已跳过无效插件清单', path)
    continue
  }
  plugins.push(plugin)
}
plugins.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
