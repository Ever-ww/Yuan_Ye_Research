import type { SkillLicense } from '../../shared/skill-rights'

// Write owns its view of the public Skills HTTP API. Import and search remain
// independent of the Skills plugin's frontend and continue to use YY's origin.
export type Recommendation = SkillLicense & {
  repo: string
  id: string
  name: string
  path: string
  description?: string
  category: string
  stars?: number | null
  branch: string
  commit: string
  seed?: boolean
  archived?: boolean
  scope?: 'research' | 'full'
}

export async function skillsApi<T>(path: string, data?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api/skills/' + path, {
    signal, cache: 'no-store', redirect: 'error',
    method: data ? 'POST' : 'GET',
    headers: data ? { 'X-YY-Action': '1', 'Content-Type': 'application/json' } : undefined,
    body: data ? JSON.stringify(data) : undefined,
  })
  const value = await response.json().catch(() => null)
  if (!response.ok || !value) {
    const hint = value?.tokenRequired ? ' 可在「设置 → Skills」配置 GitHub Token。' : ''
    throw new Error((typeof value?.detail === 'string' ? value.detail : '暂时无法读取 Skills 广场。') + hint)
  }
  return value
}

// Interleave the top-ranked repositories per writing task so a large
// collection cannot occupy every place. The catalog supplies current paths,
// stars, descriptions and commit IDs. No GitHub requests on tab open.
export async function recommendations(signal: AbortSignal) {
  const results = await Promise.allSettled(
    ['论文写作', 'LaTeX 排版', '科研绘图', '引用管理'].map(async category => {
      const params = new URLSearchParams({ category, q: category.split(' ')[0], grouped: 'true', sort: 'research', size: '6' })
      const { items } = await skillsApi<{ items: Recommendation[] }>('catalog?' + params, undefined, signal)
      return items.filter(s => s && !s.archived && /^[\w-]+\/[\w.-]+$/.test(s.repo) &&
        !/\/\.{1,2}$/.test(s.repo) && typeof s.path === 'string' && s.path.split('/').at(-1) === 'SKILL.md' &&
        (s.seed ? s.scope !== 'research' : /^[a-f0-9]{32}$/.test(s.id) && /^[a-f0-9]{40}$/.test(s.commit)))
    }),
  )
  const groups = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
  const selected = new Map<string, Recommendation>()
  for (let i = 0; i < Math.max(0, ...groups.map(group => group.length)); i++) {
    for (const group of groups) {
      const item = group[i]
      if (item && !selected.has(item.repo.toLowerCase())) selected.set(item.repo.toLowerCase(), item)
    }
  }
  return { items: Array.from(selected.values()).slice(0, 8), partial: groups.length < results.length }
}
