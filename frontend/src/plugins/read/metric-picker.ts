import { ExternalLink, FileText, RefreshCw, RotateCcw, Search, createElement } from 'lucide'
import { badges, defaultMetrics, type MetricOption, type RatingSettings } from './ratings'
import './metric-picker.css'

const common = new Map([
  ['sciif', '影响因子 IF'], ['sci', 'JCR 分区'], ['sciUp', '中科院分区'], ['ccf', 'CCF'],
  ['sciif5', '五年 IF'], ['jci', 'JCI'], ['eii', 'EI'], ['cssci', 'CSSCI'],
])
const categories = { all: '全部', publication: '期刊与会议', school: '高校评级', custom: '自定义' }
type Category = keyof typeof categories
const icon = (shape: typeof Search) => createElement(shape, { width: 16, height: 16, 'aria-hidden': 'true' })
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s-]+/g, '')
const inCategory = (item: MetricOption, category: Category) => category === 'all' ||
  item.category === category || (category === 'school' && item.school)

export function metricPicker(root: HTMLElement) {
  root.innerHTML = `
    <header><h4>文献列表标签</h4><button type="button" class="rs-reset">恢复默认</button></header>
    <p class="rs-note">查询时自动补充新指标。其他高校和学科目录可在数据集市场添加后同步。</p>
    <section role="group" aria-label="常用指标">
      <h5>常用指标 <span class="rs-count" aria-live="polite"></span></h5>
      <div class="rs-common"></div>
    </section>
    <section role="group" aria-label="更多指标">
      <div class="rs-discover">
        <h5>更多指标</h5>
        <a href="https://www.easyscholar.cc/console/rank/market" target="_blank" rel="noopener noreferrer">数据集市场</a>
        <button type="button" class="rs-sync" hidden title="用已保存的密钥查询一次 Nature，补充账号中的指标">同步指标</button>
      </div>
      <div class="rs-search">
        <input type="search" aria-label="搜索指标、学校名称或缩写" placeholder="搜索指标、学校名称或缩写" autocomplete="off">
      </div>
      <div class="rs-categories">
        <div role="tablist" aria-label="指标分类"></div>
        <span class="rs-count" aria-live="polite"></span>
      </div>
      <div id="rs-options" role="tabpanel" class="rs-options"></div>
    </section>
    <div role="group" aria-label="列表预览" class="rs-metric-preview">
      <span>列表预览</span><div></div>
    </div>`
  const reset = root.querySelector<HTMLButtonElement>('.rs-reset')!
  const search = root.querySelector('input')!
  const primary = root.querySelector<HTMLElement>('.rs-common')!
  const tabs = root.querySelector<HTMLElement>('[role=tablist]')!
  const panel = root.querySelector<HTMLElement>('.rs-options')!
  const sync = root.querySelector<HTMLButtonElement>('.rs-sync')!
  sync.prepend(icon(RefreshCw))
  root.querySelector('.rs-discover a')!.append(icon(ExternalLink))
  const market = document.createElement('div')
  market.className = 'rs-market'
  const hint = document.createElement('span')
  hint.className = 'rs-note'
  hint.textContent = '市场检索词 · 在 easyScholar 添加后同步'
  const [commonCount, extraCount] = root.querySelectorAll<HTMLElement>('.rs-count')
  const preview = root.querySelector<HTMLElement>('.rs-metric-preview div')!
  const empty = document.createElement('p')
  empty.setAttribute('role', 'status')
  const showAll = document.createElement('button')
  showAll.type = 'button'
  reset.prepend(icon(RotateCcw))
  search.before(icon(Search))

  let sample: RatingSettings['ratingPreview']
  let current: Category = 'school'
  let selected = new Set<string>()
  let visible = 0
  let suggestions: RatingSettings['marketSuggestions'] = []
  const options = new Map<string, { item: MetricOption; input: HTMLInputElement; label: HTMLLabelElement; terms: string }>()
  const buttons = (Object.keys(categories) as Category[]).map(category => {
    const button = document.createElement('button')
    button.type = 'button'
    button.id = 'rs-category-' + category
    button.textContent = categories[category]
    button.setAttribute('role', 'tab')
    button.setAttribute('aria-controls', panel.id)
    button.onclick = () => { current = category; filter() }
    tabs.append(button)
    return button
  })
  showAll.onclick = () => {
    const all = buttons[0]
    all.click()
    all.focus()
  }

  tabs.onkeydown = event => {
    const index = buttons.indexOf(event.target as HTMLButtonElement)
    const count = buttons.length
    const next = { ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count,
      Home: 0, End: count - 1 }[event.key]
    if (next === undefined) return
    event.preventDefault()
    buttons[next].focus()
    buttons[next].click()
  }

  function paint() {
    let main = 0, extra = 0
    for (const key of selected) {
      if (common.has(key)) main++
      else if (!options.get(key)?.label.hidden) extra++
    }
    commonCount.textContent = '已选 ' + main + ' 项'
    extraCount.textContent = '已选 ' + extra + ' / ' + visible + ' 项'
    const data = sample ?? {
      publication: '示例',
      metrics: Array.from(options.values(), ({ item }) => ({ ...item, value: '' })),
    }
    const source = document.createElement('span')
    source.textContent = [data.publication, sample?.year].filter(Boolean).join(' · ')
    source.title = source.textContent
    const group = badges(data, [...selected])
    preview.replaceChildren(icon(FileText), source, group)
    if (!group.childElementCount) preview.append(selected.size ? '该文献暂无匹配标签' : '不显示评级标签')
  }

  function filter() {
    const query = normalize(search.value)
    const id = 'rs-category-' + current
    for (const button of buttons) {
      button.tabIndex = button.id === id ? 0 : -1
      button.setAttribute('aria-selected', String(button.id === id))
    }
    panel.setAttribute('aria-labelledby', id)
    let matches = 0, elsewhere = 0, pinned = 0
    for (const { item, label, terms } of options.values()) {
      const found = terms.includes(query)
      if (common.has(item.key)) {
        label.classList.toggle('rs-found', !!query && found)
        if (query && found) pinned++
        continue
      }
      label.hidden = !found || !inCategory(item, current)
      if (!label.hidden) matches++
      else if (found) elsewhere++
    }
    visible = matches
    market.replaceChildren(hint)
    for (const { label, aliases, school } of suggestions) {
      if (query && ![label, ...aliases].some(term => normalize(term).includes(query))) continue
      if ((current === 'school' && !school) || (current === 'publication' && school)) {
        elsewhere++
        continue
      }
      const term = document.createElement('span')
      term.textContent = label
      term.title = [label, ...aliases].join(' · ')
      market.append(term)
    }
    market.hidden = market.childElementCount === 1
    empty.hidden = matches > 0 || (!query && !market.hidden)
    empty.textContent = pinned ? '上方常用指标中有 ' + pinned + ' 项匹配'
      : query ? '当前分类下没有已添加的匹配项' : '暂未收到此类指标'
    if (!matches && query && elsewhere) {
      showAll.textContent = '在「全部」查看 ' + elsewhere + ' 项结果'
      empty.append(' ', showAll)
    }
    panel.scrollTop = 0
    paint()
  }

  function select(keys: string[]) {
    selected = new Set(keys.filter(key => options.has(key)))
    for (const [key, { input }] of options) input.checked = selected.has(key)
    paint()
  }

  function load(data: RatingSettings, keepSelection = false) {
    sample = data.ratingPreview
    suggestions = data.marketSuggestions ?? []
    if (!keepSelection) {
      search.value = ''
      current = 'school'
    }
    options.clear()
    primary.replaceChildren()
    panel.replaceChildren()
    const byKey = new Map(data.metricOptions.map(item => [item.key, item]))
    const names = new Map<string, number>()
    for (const item of byKey.values()) names.set(item.label, (names.get(item.label) ?? 0) + 1)
    for (const key of new Set([...common.keys(), ...byKey.keys()])) {
      const item = byKey.get(key)
      if (!item) continue
      let name = common.get(key) ?? item.label
      if (item.category === 'custom' && (names.get(item.label) ?? 0) > 1) name += ' · ' + key.slice(-6)
      const label = document.createElement('label')
      label.className = 'rs-automatic'
      const terms = [name, item.label, ...(item.aliases ?? [])]
      if (item.category !== 'custom') terms.push(key)
      label.title = [...new Set(terms)].join(' · ')
      const input = document.createElement('input')
      input.type = 'checkbox'
      input.value = key
      input.onchange = () => {
        if (input.checked) selected.add(key)
        else selected.delete(key)
        paint()
      }
      label.append(input, name)
      options.set(key, { item, input, label, terms: normalize(label.title) })
      const container = common.has(key) ? primary : panel
      container.append(label)
    }
    panel.append(empty, market)
    select(keepSelection ? [...selected] : data.selectedMetrics)
    filter()
  }

  search.oninput = filter
  search.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing) event.preventDefault()
    if (event.key === 'Escape' && search.value) {
      event.preventDefault()
      event.stopPropagation()
      search.value = ''
      filter()
    }
  }
  reset.onclick = () => {
    select(defaultMetrics)
    search.value = ''
    filter()
    root.dispatchEvent(new Event('input', { bubbles: true }))
  }
  return { load, sync, values: () => [...selected] }
}
