import type { SkillLicense } from '../../shared/skill-rights'

export type Skill = SkillLicense & {
  scope?: 'research'|'full'
  id: string; repo: string; path: string; name: string; description: string; branch: string; category: string
  topics: string[]; url: string; stars?: number; forks?: number; updatedAt?: string
  stale?: boolean; archived?: boolean; seed?: boolean; version?: string; commit?: string
  repoDescription?: string; skillCount?: number; paths?: string[]; categories?: string[]; matchedTerms?: string[]
}
export type Member = Pick<Skill,'id'|'name'|'path'|'description'|'category'|'version'>
export type Detail = Skill & { text: string; readme: string; readmeError?: string; readmePath: string; files: string[]
  skillDeferred?: boolean; filesDeferred?: boolean
  skills?: Member[]; packageError?: string; tokenRequired?: boolean; retryAt?: string }
export type Page = { items: Skill[]; total: number; page: number; size: number }
export type Settings = { topics: string[]; keywords: string[]; autoSync: boolean; syncTime: string; sort: string; hasToken: boolean; checkUpdates: boolean
  catalogRepo: string; catalogCount: number; catalogUpdatedAt: string; catalogAuto: boolean
  catalogPackages?: number|null; catalogPending?: number|null; catalogDescribed?: number|null
  catalogCheckedAt?: string|null; catalogNextRunAt?: string|null; catalogNextCheck?: string|null
  catalogStatus?: 'ok'|'partial'|'stale'|'error'|'unknown' }
export type Progress = { running: boolean; done: number; total: number; found: number; message: string
  errors: string[]; lastSync?: string; nextRetry?: string; tokenRequired?: boolean; shared?: boolean }
export type Installed = SkillLicense & { name: string; origin: string; path: string; branch: string; version: string; commit?: string; bindings?: string[]
  files: string[]; text: string; consumers: string[]; warnings: string[]; noteEnabled: boolean; installed?: boolean }
export type Library = { directory: string; items: Installed[] }
export const categories = ['文献检索','论文阅读','论文写作','科研绘图','数据分析','统计分析','数学推导','实验设计',
  '代码实现','机器学习','深度学习','同行评审','论文修订','LaTeX 排版','引用管理','知识管理','科研自动化','其他']
export const sorts = {research:'科研优先', stars:'按 Star 排序', updated:'最近更新', relevance:'按相关性'}
export function localTime(date?:string|null) {
  if (!date || !Number.isFinite(Date.parse(date))) return ''
  return new Date(date).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'})
}
export class GitHubLimit extends Error {
  constructor(reason:string, readonly tokenRequired:boolean, retryAt?:string) {
    const time = localTime(retryAt)
    super(reason + (time ? ' 可重试时间 '+time : ''))
  }
}
export async function api<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const form = body instanceof FormData
  const res = await fetch('/api/skills/' + path, {signal, cache: 'no-store', redirect: 'error',
    method: !body ? 'GET' : path === 'settings' ? 'PATCH' : 'POST',
    headers: body ? {'X-YY-Action':'1', ...(!form && {'Content-Type':'application/json'})} : {},
    body: !body ? undefined : form ? body : JSON.stringify(body),
  })
  const result = await res.json().catch(() => null)
  if (res.status === 429) throw new GitHubLimit(
    typeof result?.detail === 'string' ? result.detail : 'GitHub 请求额度已用完，请稍后重试。',
    result?.tokenRequired === true, result?.retryAt)
  if (!res.ok || !result) throw Error(typeof result?.detail === 'string' ? result.detail :
    res.status === 404 || !result ? '请重新启动 YY，加载新版 Skills 服务。' : '技能服务请求失败，请重试。')
  return result
}
export const originOf = (item: Installed) => item.origin.replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '')
export function packageTitle(s:Skill) {
  if (!s.skillCount || (s.scope==='research' && s.skillCount===1)) return s.name
  const repo = s.repo.split('/').pop() || s.name
  return s.scope==='research' ? repo+' · 科研技能' : repo
}
export const hasCollection = (s: Skill) => (s.skillCount ?? 1) > 1 || !!(s.skillCount && s.seed)
export function formatRepoCount(count?: number) {
  if (count == null) return '待同步'
  return count < 1000 ? String(count) : (Math.round(count / 100) / 10).toFixed(1) + 'k'
}
export const repoLink = (repo: string) => /^[\w-]+\/[\w.-]+$/.test(repo) ? 'https://github.com/' + repo : ''
export const versionOf = (i: Installed) => ({name:i.name, version:i.version})

// Only search terms go to the local catalog. The user's full question is never a GitHub query.
export function terms(query: string) {
  const words = query.match(/[a-zA-Z][\w+-]{1,40}|[\u4e00-\u9fa5]+/g) || []
  const known = ['参考文献核查','引用核查','文献核验','文献综述','参考文献','文献管理','引用管理','同行评审','审稿回复','审稿','论文润色','论文翻译','写论文',
    '科研可视化','科学可视化','科研示意图','论文摘要','流程图','数据清洗','数据预处理','消融实验','假设生成','知识图谱',
    '学术海报','时间序列','因果推断','专利检索','自然语言处理','计算机视觉','生物信息学','生信分析','计量经济学',
    '论文阅读','学术写作','文献调研','实验复现','学术汇报','开题报告','数据可视化','荟萃分析','元分析','学术研究',...categories,
    '实验','绘图','画图','图表','折线图','可编辑','综述','调研','公式','检索','写作','论文','文献','排版','引用','统计','分析']
  const tags = [...words.filter(w => /^[a-z]/i.test(w) && !/^(skill[s]?|github|find|for|and|the|with)$/i.test(w))]
  for (const key of known) if (query.includes(key) && !tags.some(t=>t.includes(key))) tags.push(key)
  return [...new Set(tags.length ? tags : words)].slice(0, 6)
}
export async function searchLocal(query: string) {
  const q = terms(query).join(' ') || query.slice(0,100)
  const page = await api<Page>('catalog?' + new URLSearchParams({q,sort:'relevance',size:'8',grouped:'true'}))
  return page.items.map(({name, repo, description}) => ({ name, repo, description:description.slice(0,240) }))
}
