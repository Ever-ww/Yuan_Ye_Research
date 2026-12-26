export interface RatingSettings {
  revision: string
  configured: boolean
  automatic: boolean
  hiddenMetrics?: string[]
  cacheCount: number
}

export interface Metric {
  key: string
  label: string
  value: string
  year?: string
}

export interface Rating extends Omit<RatingSettings, 'cacheCount'> {
  doi?: string
  publication?: string
  metrics?: Metric[]
  checked?: string
  stale?: boolean
  fromCache?: boolean
}

export const ratingChanges = new EventTarget()
export const listMetrics = new Map([
  ['sci', 'JCR 分区'], ['sciif', '影响因子'], ['ccf', 'CCF'],
  ['sciUp', '中科院升级版'], ['other', '其他评级'],
])

export function metricName(metric: Metric) {
  return metric.label + ' ' + metric.value
}

export function impact(rating?: Rating) {
  const value = rating?.metrics?.find(field => field.key === 'sciif')?.value
  return value && Number.isFinite(Number(value)) ? Number(value) : -1
}

export function updateRatingFilter(filter: HTMLSelectElement, ratings: Rating[]) {
  const current = filter.value
  const categories = new Set<string>()
  for (const data of ratings) {
    for (const field of data.metrics ?? []) {
      if (['sci', 'ccf', 'cssci', 'pku', 'sciUp'].includes(field.key)) categories.add(metricName(field))
    }
  }
  filter.replaceChildren(new Option('全部评级', ''), new Option('IF 从高到低', 'impact'),
    new Option('已有评级', 'rated'), new Option('暂无评级', 'missing'),
    ...[...categories].sort().map(name => new Option(name, name)))
  filter.value = current
  if (filter.selectedIndex < 0) filter.selectedIndex = 0
}
