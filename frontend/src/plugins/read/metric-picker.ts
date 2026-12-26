import { FileText, RotateCcw, Search, createElement } from 'lucide'
import { badges, defaultMetrics, type MetricOption, type RatingSettings } from './ratings'
import './metric-picker.css'

const common = new Map([
  ['sciif', '影响因子 IF'], ['sci', 'JCR 分区'], ['sciUp', '中科院分区'], ['ccf', 'CCF'],
  ['sciif5', '五年 IF'], ['jci', 'JCI'], ['eii', 'EI'], ['cssci', 'CSSCI'],
])
const categories = { all: '全部', publication: '期刊与会议', school: '高校评级', custom: '自定义' }
type Category = keyof typeof categories
const icon = (shape: typeof Search) => createElement(shape, { width: 16, height: 16, 'aria-hidden': 'true' })
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '')

export function metricPicker(root: HTMLElement) {
  root.innerHTML = `
    <header><h4>文献列表标签</h4><button type="button" class="rs-reset">恢复默认</button></header>
    <p class="rs-note">除内置指标外，easyScholar 查询返回的新指标也会加入选项，默认不勾选。</p>
    <section role="group" aria-label="常用指标">
      <h5>常用指标 <span class="rs-count" aria-live="polite"></span></h5>
      <div class="rs-common"></div>
    </section>
    <section role="group" aria-label="更多指标">
      <h5>更多指标</h5>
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
      else if (current === 'all' || options.get(key)?.item.category === current) extra++
    }
    commonCount.textContent = '已选 ' + main + ' 项'
    extraCount.textContent = '已选 ' + extra + ' 项'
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
    let matches = 0, elsewhere = 0
    for (const { item, label, terms } of options.values()) {
      if (common.has(item.key)) continue
      const found = terms.includes(query)
      label.hidden = !found || (current !== 'all' && item.category !== current)
      if (!label.hidden) matches++
      else if (found) elsewhere++
    }
    empty.hidden = matches > 0
    empty.textContent = query ? '当前分类下没有匹配项' : '暂未收到此类指标'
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
    if (keepSelection) { paint(); return }
    search.value = ''
    current = 'school'
    options.clear()
    primary.replaceChildren()
    panel.replaceChildren()
    const byKey = new Map(data.metricOptions.map(item => [item.key, item]))
    for (const key of new Set([...common.keys(), ...byKey.keys()])) {
      const item = byKey.get(key)
      if (!item) continue
      const name = common.get(key) ?? item.label
      const label = document.createElement('label')
      label.className = 'rs-automatic'
      label.title = item.category === 'custom' || name === key ? name : name + ' · ' + key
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
    panel.append(empty)
    select(data.selectedMetrics)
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
  return { load, values: () => [...selected] }
}
