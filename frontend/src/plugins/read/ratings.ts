import './ratings.css'

export interface MetricOption {
  key: string
  label: string
  category: 'school' | 'publication' | 'custom'
  aliases?: string[]
  school?: boolean
}

export interface RatingSettings {
  revision: string
  configured: boolean
  automatic: boolean
  selectedMetrics: string[]
  metricOptions: MetricOption[]
  marketSuggestions: { label: string; aliases: string[]; school: boolean }[]
  ratingPreview?: { publication: string; year?: string; metrics: Metric[] }
  cacheCount: number
}

export interface Metric {
  key: string
  label: string
  value: string
  year?: string
}

export interface Rating extends Pick<RatingSettings, 'revision' | 'configured' | 'automatic' | 'selectedMetrics'> {
  doi?: string
  publication?: string
  metrics?: Metric[]
  checked?: string
  stale?: boolean
  fromCache?: boolean
}

export const ratingChanges = new EventTarget()
export const defaultMetrics = ['sciif', 'sci', 'sciUp', 'ccf']

// A missing selection means full details. An empty selection intentionally
// shows no badges in the library or the settings preview.
export function badges(data: Pick<Rating, 'publication' | 'metrics'>, selection?: string[]) {
  const group = document.createElement('span')
  group.className = 'rl-badges'
  const all = data.metrics ?? []
  let fields = all
  if (selection) {
    const byKey = new Map(all.map(field => [field.key, field]))
    fields = selection.map(key => byKey.get(key)).filter((field): field is Metric => !!field)
  }
  for (const field of selection ? fields.slice(0, 3) : fields) {
    const badge = document.createElement('span')
    if (['sci', 'sciif', 'ccf'].includes(field.key)) badge.dataset.metric = field.key
    badge.textContent = [field.label, field.value, field.year].filter(Boolean).join(' ')
    badge.title = [data.publication, badge.textContent, 'easyScholar'].filter(Boolean).join(' · ')
    group.append(badge)
  }
  if (selection && fields.length > 3) {
    const rest = document.createElement('span')
    rest.className = 'rl-more-metrics'
    rest.textContent = '+' + (fields.length - 3)
    rest.title = fields.slice(3).map(metricName).join('\n')
    rest.setAttribute('aria-label', '更多指标 ' + rest.title)
    group.append(rest)
  }
  return group
}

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
