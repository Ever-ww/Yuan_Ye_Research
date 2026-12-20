import type { ProviderEntry, ProviderSummary } from '../../shared/translation'

// Write owns each request. A closed project or popover can cancel it without
// touching the reader's provider cache or any other document.
async function request(path: 'providers' | 'providers?cached=true' | 'translate', signal: AbortSignal, body?: object) {
  const response = await fetch('/api/read/' + path, {
    signal, cache: 'no-store', redirect: 'error',
    method: body ? 'POST' : 'GET',
    headers: body ? { 'X-YY-Action': '1', 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  }).catch(error => {
    if (signal.aborted) throw error
    throw new Error('无法连接 YY，请检查本机服务后重试。')
  })
  const result = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(typeof result?.detail === 'string' ? result.detail : '翻译服务请求失败，请重试。')
  }
  return result
}

export async function listProviders(signal: AbortSignal, probeOrca = false): Promise<ProviderEntry[]> {
  // The lightweight endpoint reads current service settings, but skips the
  // potentially slow Orca process check. Only the selected Bot needs a probe.
  const list = await request(probeOrca ? 'providers' : 'providers?cached=true', signal)
  if (!Array.isArray(list) || list.some(p => !p?.id || !Array.isArray(p.models) ||
      (p.configured && !p.revision))) {
    throw new Error('无法确认翻译服务配置，请重新检测。')
  }
  for (const provider of list) {
    if (provider.id === 'orca' && provider.agentOverride) {
      provider.configured = false
      provider.botHint = '旧版后台使用了单独的 Agent 设置，请更新并重启 YY。'
    }
  }
  return list
}

export async function translateSelection({ id, revision }: ProviderSummary, model: string,
    text: string, signal: AbortSignal): Promise<string> {
  // Only the selected passage goes to the translation service. No project,
  // paper or conversation identifiers belong to this single-shot request.
  const result = await request('translate', signal, {
    provider: id, model, revision, text, source: 'en', target: 'zh',
  })
  if (typeof result?.text !== 'string') throw new Error('未收到完整译文，请重试。')
  return result.text
}
