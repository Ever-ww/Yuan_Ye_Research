// Public provider metadata returned by YY. Request and cache lifetimes belong to each caller.
export interface ProviderSummary {
  id: string
  name: string
  kind: 'engine' | 'llm'
  models: string[]
  configured: boolean
  local: boolean
  revision: string
  agent: string
  botMode?: 'native' | 'builtin' | 'unavailable'
  botHint?: string
}

// A cached list may include the last known Bot until Orca is probed again.
export type ProviderEntry = ProviderSummary & { needsProbe?: boolean }
