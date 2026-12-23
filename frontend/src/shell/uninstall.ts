const endpoint = '/api/yy/uninstall'

// The browser can request the native window only. The Windows helper owns the
// list of items, the selection, and the confirmation of any changes.
export function mount(container: HTMLElement) {
  const controller = new AbortController()
  const { signal } = controller
  const root = document.createElement('section')
  root.className = 'yy-uninstall'
  root.setAttribute('aria-label', '存储与卸载')
  root.innerHTML = `
    <header>
      <h3>YY-Research <span hidden></span></h3>
      <button type="button" disabled>正在检测…</button>
    </header>
    <p>打开向导不会删除文件。请先保存工作，等待任务结束，再到本机窗口选择清理项并确认。</p>
    <p role="status"></p>
    <p role="alert"></p>
    <dl hidden>
      <dt>程序与缓存</dt>
      <dd></dd>
      <dt>科研资料与个人设置</dt>
      <dd>默认保留文献、论文项目、笔记、已下载的 Skills 和用户配置。清理科研资料前，请先备份。</dd>
      <dt>第三方软件</dt>
      <dd>默认保留 Orca 和 TinyTeX。可单独卸载有 YY 安装记录的 TinyTeX。清理安装包不会卸载软件。</dd>
    </dl>`
  container.append(root)
  const badge = root.querySelector('span')!
  const button = root.querySelector('button')!
  const status = root.querySelector<HTMLElement>('[role=status]')!
  const error = root.querySelector<HTMLElement>('[role=alert]')!
  const details = root.querySelector('dl')!
  const request = { mode: 'same-origin', cache: 'no-store', redirect: 'error' } as const
  let action = ''

  async function detect() {
    button.disabled = true
    button.textContent = '正在检测…'
    error.textContent = ''
    try {
      const response = await fetch(endpoint, {
        ...request, signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      })
      const info = await response.json()
      if (signal.aborted) return
      if (!response.ok || typeof info?.supported !== 'boolean' || typeof info.portable !== 'boolean') {
        throw new Error()
      }
      if (!info.supported || window.top !== window.self) {
        button.hidden = true
        status.textContent = '请在 Windows 本机浏览器中直接打开 YY 工作台，使用清理与卸载向导。'
        return
      }
      badge.textContent = info.portable ? 'Windows 便携版' : '源码版'
      root.querySelector('dd')!.textContent = info.portable
        ? '可以移除当前便携版程序及其内置运行环境，也可以单独清理缓存和日志。'
        : '可以清理本机缓存、日志和所选用户数据，保留源码与开发环境。'
      badge.hidden = details.hidden = false
      action = info.portable ? '打开卸载向导' : '打开清理向导'
      button.textContent = action
    } catch {
      if (signal.aborted) return
      error.textContent = '无法检测本机向导。请确认已启动新版 YY，再重新检测。'
      button.textContent = '重新检测'
    }
    button.disabled = false
  }

  button.onclick = async event => {
    if (!event.isTrusted || event.detail > 1 || button.disabled || signal.aborted) return
    if (!action) return detect()
    button.disabled = true
    button.textContent = '正在打开…'
    error.textContent = status.textContent = ''
    try {
      const response = await fetch(endpoint, {
        ...request, method: 'POST', headers: { 'X-YY-Action': '1' }, signal: AbortSignal.timeout(30000),
      })
      const result = await response.json()
      if (signal.aborted) return
      if (response.status === 202 && result?.opened === true) {
        status.textContent = '本机向导已打开，请在 Windows 窗口中继续。'
      } else if (!response.ok && typeof result?.error === 'string' && result.error) {
        error.textContent = result.error
      } else {
        throw new Error()
      }
    } catch {
      if (signal.aborted) return
      error.textContent = '未收到打开结果。请先检查 Windows 任务栏，确认向导未打开后再试。'
    } finally {
      button.disabled = false
      button.textContent = action
    }
  }
  void detect()
  return () => { controller.abort(); root.remove() }
}
