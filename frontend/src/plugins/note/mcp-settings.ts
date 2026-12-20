import { Cable } from 'lucide'
import { refreshMcp, watchMcp } from './mcp'
import { icon } from './split'

export function mcpSettings(parent: AbortSignal) {
  const root = document.createElement('section')
  root.className = 'yn-mcp'
  root.hidden = true
  root.setAttribute('aria-label', 'Note MCP')
  root.innerHTML = `
    <div class="yn-setting">
      <h3>Note MCP</h3><span role="status"></span>
      <button type="button" aria-describedby="yn-mcp-info" hidden></button>
    </div>
    <p id="yn-mcp-info" aria-live="polite"></p>`
  root.querySelector('h3')!.prepend(icon(Cable, 16))
  const status = root.querySelector<HTMLElement>('[role=status]')!
  const button = root.querySelector('button')!
  const info = root.querySelector('p')!
  watchMcp(parent, ({ state, hint, pending }) => {
    if (pending) {
      button.disabled = true
      button.hidden = pending === 'check' || !button.textContent
      status.classList.remove('ready')
      status.textContent = pending === 'check' ? '正在检测…' : pending === 'connect' ? '正在连接…' : '正在断开…'
      if (pending === 'check') info.textContent = ''
      return
    }
    const connected = state === 'connected'
    const conflict = state === 'conflict'
    const canChange = connected || state === 'disconnected'
    status.classList.toggle('ready', connected && !hint)
    status.textContent = connected ? (hint ? '已配置' : '已连接')
      : canChange ? '未连接' : conflict ? '名称冲突' : '暂不可用'
    info.textContent = hint || (connected
      ? '从下一轮起，小记可检索和阅读本机笔记、查看标签和反向链接。断开 MCP 不影响笔记或原有文件工具。'
      : canChange ? '仅为小记连接本机笔记库，支持检索和阅读笔记、查看标签和反向链接。'
      : conflict ? '请在 Orca 中核对小记的同名工具，然后重新检测。' : '请检查 Note 和 Orca，然后重新检测。')
    button.hidden = !canChange
    button.disabled = !canChange
    button.textContent = connected ? '断开 MCP' : '连接 MCP'
    button.onclick = canChange ? () => refreshMcp(connected ? 'disconnect' : 'connect') : null
  })

  return {
    root,
    detect(ready: boolean) {
      root.hidden = !ready
      if (ready) void refreshMcp()
    },
  }
}
