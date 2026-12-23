export interface AgentCheck {
  id: string
  name: string
  status: 'found' | 'missing' | 'invalid' | 'unknown'
  source: 'override' | 'path' | 'managed' | 'default'
  reason?: 'stale-extension' | 'missing-file' | 'command-format' | 'not-on-path' | 'access' | 'unverified'
    | 'unsupported-runtime' | 'missing-dependency' | 'disabled'
}

export interface Report {
  desktop: { installed: boolean | null; version: string | null; error?: string }
  profile: 'local-default' | 'missing' | 'unavailable' | 'unsupported'
  agents: AgentCheck[]
}

export async function inspectEnvironment(signal: AbortSignal): Promise<Report> {
  const response = await fetch('/api/orca/diagnostics', {
    method: 'POST', headers: { 'X-YY-Action': '1' }, cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(35000)]),
  })
  const result = await response.json()
  if (!response.ok || !result?.desktop || !Array.isArray(result.agents)) throw new Error('No report')
  return result
}

const sources = { path: '系统路径', override: '自定义命令', managed: 'Orca 托管', default: '默认命令' }
const states = { found: '已找到', missing: '路径失效', invalid: '命令异常', unknown: '待确认' }
const reasons = {
  'stale-extension': 'Orca 指向的 VS Code 扩展程序已不存在。扩展更新后版本目录会变化，建议在桌面端重置命令。',
  'missing-file': '自定义命令指向的程序未找到。请在桌面端核对安装位置，或重置为默认命令。',
  'missing-dependency': '已找到 DeepSeek Harness 启动程序，但缺少配套命令 dsh。请检查 dsh 是否已安装并加入 PATH。',
  'unsupported-runtime': '当前 Orca 版本不支持在 Windows 上启动此 Agent。',
  disabled: '已在 Orca 中停用，不执行启动检测。',
  'command-format': '命令格式无法用于直接启动。请在桌面端检查程序名、引号和参数，将环境变量单独填入「环境」。',
  'not-on-path': '在 YY 的 PATH 中未找到程序。Orca 可能使用独立环境或托管版本，请在桌面端点「刷新」核对，按需安装。',
  access: '没有权限检查此位置。请用安装该程序的 Windows 账户打开 Orca 核对。',
  unverified: '无法确认程序位置。请在 Orca 桌面端查看此代理的安装和命令设置。',
}

export function commandPriority(agent: AgentCheck) {
  if (agent.reason === 'disabled' || agent.reason === 'unsupported-runtime') return 4
  if (agent.status === 'invalid' || agent.status === 'missing') return 0
  if (agent.source === 'override') return 1
  return agent.status === 'found' ? 2 : 3
}

export function agentRow(agent: AgentCheck, profile: Report['profile']) {
  const row = document.createElement('li')
  row.dataset.state = agent.status
  row.innerHTML = `
    <details>
      <summary>
        <strong></strong><span class="command-source"></span>
        <span class="command-state"></span>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
             stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>
      </summary>
      <p></p>
    </details>`
  row.querySelector('strong')!.textContent = agent.name
  row.querySelector('.command-source')!.textContent = profile !== 'local-default' ? '配置未知'
    : agent.reason === 'stale-extension' ? 'VS Code 扩展'
    : agent.source === 'default' && agent.status === 'found' ? '常用安装目录' : sources[agent.source]
  row.querySelector('.command-state')!.textContent = agent.reason === 'unsupported-runtime' ? '不支持'
    : agent.reason === 'disabled' ? '已停用'
    : agent.reason === 'missing-dependency' ? '缺少依赖' : states[agent.status]
  row.querySelector('p')!.textContent = agent.status === 'found'
    ? agent.source === 'override' ? '找到自定义命令的程序文件。更新软件后，版本目录可能发生变化。'
      : '找到程序文件。如聊天仍然失败，请在 Orca 中核对运行主机和登录状态。'
    : reasons[agent.reason ?? 'unverified']
  row.querySelector('details')!.open = agent.status === 'invalid' || agent.status === 'missing'
  return row
}
