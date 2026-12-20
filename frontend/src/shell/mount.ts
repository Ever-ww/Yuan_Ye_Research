import type { PluginLifecycle, PluginPanel } from '../plugins/contract'

// A running tab can outlive its hashed chunks when YY is updated in place.
async function hasNewBuild() {
  const selector = 'script[type="module"][src]'
  const current = document.querySelector(selector)?.getAttribute('src')
  if (!current) return false
  try {
    const response = await fetch('/index.html', {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(3000),
    })
    if (!response.ok) return false
    const html = new DOMParser().parseFromString(await response.text(), 'text/html')
    const next = html.querySelector(selector)?.getAttribute('src')
    return !!next && next !== current
  } catch {
    return false
  }
}

// A dialog can close, or a plugin can be disabled, before its import resolves.
export function mountPanel(
  container: HTMLElement, name: string, load: () => Promise<PluginPanel>, beforeReload?: () => void,
  lifecycle?: PluginLifecycle,
) {
  let disposed = false
  let importFailed = false
  let dispose: (() => void) | undefined
  async function render() {
    const loading = document.createElement('p')
    loading.className = 'plugin-loading'
    loading.setAttribute('role', 'status')
    loading.textContent = `正在打开 ${name}…`
    container.replaceChildren(loading)
    let loaded = false
    try {
      const module = await load()
      loaded = true
      if (disposed) return
      loading.remove()
      dispose = module.mount(container, lifecycle)
      container.dispatchEvent(new CustomEvent('yy:panel-mounted', { bubbles: true }))
    } catch (error) {
      if (disposed) return
      console.error(`无法载入插件 ${name}`, error)
      const updated = !loaded && await hasNewBuild()
      if (disposed) return
      // Browsers can retain a failed dynamic import for the life of the document.
      const refresh = updated || (!loaded && importFailed)
      importFailed = !loaded
      const message = document.createElement('p')
      message.setAttribute('role', 'alert')
      message.textContent = updated
        ? 'YY 已更新，请先保存草稿，再刷新工作台。'
        : refresh ? `仍然无法打开 ${name}，请先保存草稿，再刷新工作台。` : `无法打开 ${name}`
      const retry = document.createElement('button')
      retry.type = 'button'
      retry.className = 'retry-button'
      retry.textContent = refresh ? '刷新工作台' : '重试'
      retry.addEventListener('click', () => {
        if (!refresh) return render()
        beforeReload?.()
        location.reload()
      }, { once: true })
      const box = document.createElement('div')
      box.className = 'plugin-error'
      box.append(message, retry)
      container.replaceChildren(box)
    }
  }
  void render()
  return () => {
    disposed = true
    try {
      dispose?.()
    } catch (error) {
      console.error(`插件 ${name} 清理失败`, error)
    }
    container.replaceChildren()
  }
}
