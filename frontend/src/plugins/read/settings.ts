import { ChevronRight, ExternalLink, Eye, EyeOff, createElement } from 'lucide'
import { api, type Provider, type ProviderInput } from './api'
import { botMode, configureXiaoshi } from './bot-settings'
import { configureEasyScholar } from './easyscholar-settings'
import { botDestination } from '../../shared/orca'
import { botSkillList } from '../../shared/bot-skills'
import { guides } from './provider-guides'
import './settings.css'

type Action = 'test' | 'save' | 'clear' | 'discover'
const icon = (shape: typeof Eye, size = 16) => createElement(shape, { width: size, height: size, 'aria-hidden': 'true' })

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') {
  const el = document.createElement(tag)
  el.className = className
  el.textContent = text
  return el
}

function button(label: string, className = '') {
  const el = node('button', label, className)
  el.type = 'button'
  return el
}

function guideLinks(entries: [string, string][]) {
  const links = node('div', '', 'rs-links')
  for (const [label, url] of entries) {
    const link = node('a', label)
    link.href = url
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.append(icon(ExternalLink, 13))
    links.append(link)
  }
  return links
}

function secretField(row: HTMLDetailsElement, key: HTMLInputElement) {
  key.autocomplete = 'new-password'
  const reveal = button('', 'rs-reveal')
  function mask(hidden: boolean) {
    key.type = hidden ? 'password' : 'text'
    reveal.title = (hidden ? '显示' : '隐藏') + '新输入的密钥'
    reveal.setAttribute('aria-label', reveal.title)
    reveal.replaceChildren(icon(hidden ? Eye : EyeOff))
  }
  mask(true)
  reveal.onclick = () => mask(key.type !== 'password')
  row.ontoggle = () => { if (!row.open) mask(true) }
  key.parentElement!.append(reveal)
  return () => mask(true)
}

function configuration(item: Provider, row: HTMLDetailsElement, signal: AbortSignal) {
  const { id } = item
  const skills = id === 'orca' ? botSkillList('translate', row, signal) : undefined
  const mode = id === 'orca' ? botMode(row, signal, 'translate') : undefined
  const form = node('form')
  form.autocomplete = 'off'
  form.noValidate = true
  form.setAttribute('aria-label', item.name + ' 配置')
  const body = node('fieldset')
  const status = node('p', '', 'rs-result')
  status.setAttribute('role', 'status')
  form.append(body, status)
  row.append(form)

  function report(text: string, kind: 'error' | 'ok' | 'pending' = 'ok') {
    status.dataset.state = kind
    status.textContent = text
  }

  async function execute(action: Action, data: ProviderInput, model?: HTMLInputElement | null) {
    if (body.disabled || signal.aborted) return
    body.disabled = true
    const pending = {
      discover: '正在检测…', test: '正在测试…', clear: '正在清除…',
      save: id === 'orca' ? '正在检测小译…' : '正在保存…',
    }
    report(pending[action], 'pending')
    try {
      if (action === 'discover') {
        if (!model) return
        const result = await api.discoverProvider(id, data, signal)
        if (signal.aborted) return
        if (!result.models.length) throw new Error('未检测到模型，请先安装或开通模型。')
        const list = node('datalist')
        list.id = model.id + '-list'
        list.append(...result.models.map(name => new Option(name, name)))
        model.list?.remove()
        model.after(list)
        model.setAttribute('list', list.id)
        if (!model.value.trim()) model.value = result.models[0]
        report('检测到 ' + result.models.length + ' 个模型，可选择或手动填写。')
      } else if (action === 'test') {
        const result = await api.testProvider(id, data, signal)
        if (!signal.aborted) report('连接成功，示例译文为「' + result.text + '」。')
      } else {
        item = action === 'save' ? await api.saveProvider(id, data, signal) : await api.clearProvider(id, item.revision, signal)
        if (signal.aborted) return
        render()
        if (id === 'orca') report(item.configured ? '小译已就绪。' : '')
        else report(action === 'save' ? '已保存，阅读器可立即使用。' : '已清除本机保存的配置。')
      }
    } catch (error) {
      if (signal.aborted) return
      const detail = (error as Error).message
      report(id === 'orca' && detail === item.botHint ? '' : detail, 'error')
    } finally {
      body.disabled = false
    }
  }

  function renderBot(tag: HTMLElement) {
    tag.textContent = !item.configured ? '暂不可用' : item.botMode === 'native' ? 'Orca 原生 Bot' : 'YY 内置'
    if (!item.configured) mode?.(body, false)
    if (!item.configured) {
      body.append(node('p', item.botHint || '请先启动本机 Orca，再重新检测。'))
      if (!item.botMode) {
        if (skills) body.append(skills.host)
        return
      }
    } else {
      body.append(node('strong', botDestination(item, '小译')))
      body.append(node('p', item.botMode === 'native'
        ? '已识别 Orca 中的「小译」。翻译模型跟随该 Bot。在 Orca 的「Bot 设置 → 智能体」更换模型后，点击「重新检测」。'
        : '已启用 YY 内置小译，使用 Orca 的默认 Agent 和模型。首次翻译或测试时会在本机创建单独的文件夹工作区。'))
    }
    if (item.botMode !== 'native' && !item.botHint?.includes('请求批准')) {
      body.append(node('p', '如需原生 Bot，在论文翻译栏选择「Orca · 小译」，点击「创建 Bot」。创建时权限固定为「请求批准」。'))
    }
    if (skills) body.append(skills.host)
    const actions = node('div', '', 'rs-actions')
    const test = button('测试连接')
    test.disabled = !item.configured
    const refresh = button('重新检测', 'rs-primary')
    actions.append(test, refresh)
    body.append(node('p', '测试连接会向小译发送固定例文「Research paper」。', 'rs-note'), actions)
    if (item.configured) mode?.(actions, true)

    refresh.onclick = () => { skills?.refresh(); void execute('save', { revision: item.revision }) }
    test.onclick = () => { void execute('test', { revision: item.revision }) }
  }

  function render(tmt = id === 'tencent' && Boolean(item.appId), proxyMode = item.proxyMode) {
    const guide = guides[tmt ? 'tmt' : id]
    const savedMode = id !== 'tencent' || Boolean(item.appId) === tmt
    const tag = row.querySelector<HTMLElement>('.rs-state')!
    tag.classList.toggle('rs-ready', item.configured)
    body.replaceChildren(guideLinks(guide.links), node('p', guide.help))
    if (id === 'orca') return renderBot(tag)
    tag.textContent = item.configured ? (item.local ? '本机' : '外部') + ' · 已配置' : '未配置'
    if (item.origin === 'environment') body.append(node('p', '当前使用环境配置，保存后优先使用这里的设置。'))
    const fields = node('div', '', 'rs-fields')
    body.append(fields)

    function field<T extends HTMLInputElement | HTMLSelectElement>(name: string, label: string, input: T) {
      const group = node('div', '', 'rs-field')
      const caption = node('label', label)
      input.name = name
      input.id = caption.htmlFor = 'rs-' + id + '-' + name
      const line = node('div', '', 'rs-line')
      line.append(input)
      group.append(caption, line)
      fields.append(group)
      return input
    }
    function entry(name: string, label: string, value = '', placeholder = '') {
      const input = field(name, label, node('input'))
      input.autocomplete = 'off'
      input.spellcheck = false
      input.value = value
      input.placeholder = placeholder
      return input
    }
    if (id === 'tencent') {
      const mode = field('mode', '接入方式', node('select'))
      mode.add(new Option('TokenHub（推荐）', 'tokenhub'))
      mode.add(new Option('TMT（旧版）', 'tmt'))
      mode.value = tmt ? 'tmt' : 'tokenhub'
      mode.onchange = () => {
        render(mode.value === 'tmt', proxyMode)
        report('')
        form.querySelector('select')?.focus()
      }
    }
    const url = guide.url ? entry('url', '服务地址', item.url) : null
    if (url) {
      url.type = 'url'
      url.required = true
    }
    const appId = guide.appId ? entry('appId', guide.appId, item.appId, '请输入 ' + guide.appId) : null
    if (appId) appId.required = true
    const key = guide.key ? entry('key', guide.key) : null
    const optional = ['libretranslate', 'ollama'].includes(id)
    const reuseKey = () => item.hasKey && savedMode && (!url || url.value.trim().replace(/\/+$/, '') === item.url)
    const isLocal = () => {
      try { return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url!.value).hostname) }
      catch { return false }
    }
    const needsKey = () => !optional && !(id === 'openai' && isLocal())
    if (key) {
      const hide = secretField(row, key)
      const describe = () => {
        key.required = needsKey() && !reuseKey()
        key.placeholder = reuseKey() ? '密钥已保存，留空保留' : key.required ? '请输入 ' + guide.key : '选填'
      }
      describe()
      url?.addEventListener('input', () => {
        // Don't send an unsaved key to a different endpoint by accident.
        key.value = ''
        hide()
        describe()
      })
    }
    const region = guide.region
      ? entry('region', id === 'microsoft' ? '区域（全局资源可留空）' : '区域', item.region || (tmt ? 'ap-guangzhou' : ''), guide.region)
      : null
    const model = item.kind === 'llm'
      ? entry('models', '模型', item.models.join(', '), '填写模型名，多个用逗号分隔') : null
    if (model) {
      model.required = true
      const detect = button('检测模型')
      detect.onclick = () => { void run('discover') }
      model.parentElement!.append(detect)
    }

    if (proxyMode) {
      const route = field('proxyMode', '代理方式', node('select'))
      const direct = new Option('直连', 'direct')
      const system = new Option('跟随系统代理', 'system')
      route.add(direct)
      route.add(system)
      const refreshRoute = () => {
        const local = !!url && isLocal()
        route.disabled = local
        direct.text = local ? '直连（本机地址）' : item.defaultProxyMode === 'direct' ? '直连（默认）' : '直连'
        system.text = item.defaultProxyMode === 'system' ? '跟随系统代理（默认）' : '跟随系统代理'
        route.value = local ? 'direct' : proxyMode!
      }
      route.onchange = () => { proxyMode = route.value === 'direct' ? 'direct' : 'system' }
      url?.addEventListener('input', refreshRoute)
      refreshRoute()
    }

    function read(discover: boolean) {
      const data: ProviderInput = { revision: item.revision }
      if (proxyMode) data.proxyMode = proxyMode
      const invalid = (field: HTMLElement, message: string) => {
        field.setAttribute('aria-invalid', 'true')
        field.focus()
        report(message, 'error')
      }
      if (url) {
        if (!url.validity.valid || !url.value.trim()) return invalid(url, '请填写完整的服务地址。')
        data.url = url.value.trim()
      }
      if (appId) {
        if (!appId.value.trim()) return invalid(appId, '请填写 ' + guide.appId + '。')
        data.appId = appId.value.trim()
      }
      if (region) data.region = region.value.trim()
      if (id === 'tencent' && !tmt) { data.appId = ''; data.region = '' }
      if (key) {
        const secret = key.value.trim()
        if (key.required && !secret) return invalid(key, '请填写 ' + guide.key + '。')
        if (secret || (item.hasKey && !reuseKey())) data.key = secret
      }
      if (!discover && model) {
        data.models = [...new Set(model.value.split(/[,，\n]/).map(m => m.trim()).filter(Boolean))]
        if (!data.models.length) return invalid(model, '请先检测或填写模型名。')
      }
      return data
    }

    const actions = node('div', '', 'rs-actions')
    const clear = button('清除配置', 'rs-clear')
    clear.hidden = item.origin !== 'saved'
    const test = button('测试连接')
    const save = button('保存', 'rs-primary')
    save.type = 'submit'
    actions.append(clear, test, save)
    const confirm = node('div', '', 'rs-actions')
    const cancel = button('取消')
    const remove = button('确认清除', 'rs-clear')
    confirm.append(node('span', '清除本机保存的配置？如有环境配置将恢复使用。'), cancel, remove)
    confirm.hidden = true
    body.append(node('p', '测试会发送一条示例文本，外部服务可能计费。', 'rs-note'), actions, confirm)

    function run(action: Action) {
      const data = action === 'clear' ? {} : read(action === 'discover')
      if (data) void execute(action, data, model)
    }
    form.oninput = () => {
      report('')
      form.querySelectorAll('[aria-invalid]').forEach(field => field.removeAttribute('aria-invalid'))
    }
    clear.onclick = () => {
      actions.hidden = true
      confirm.hidden = false
      cancel.focus()
    }
    cancel.onclick = () => {
      confirm.hidden = true
      actions.hidden = false
      clear.focus()
    }
    remove.onclick = () => { void run('clear') }
    test.onclick = () => { void run('test') }
    form.onsubmit = event => {
      event.preventDefault()
      if (confirm.hidden) void run('save')
    }
  }
  render()
}

export function mount(container: HTMLElement) {
  const lifetime = new AbortController()
  const root = node('section', '', 'read-settings')
  container.append(root)
  root.append(node('p', '展开任一服务即可配置。密钥保存在本机，保存后无需重启。'))
  function section(title: string) {
    const group = node('section')
    group.append(node('h3', title))
    root.append(group)
    return group
  }
  function entry(group: HTMLElement, id: string, name: string) {
    const row = node('details')
    if (id === 'easyscholar') row.dataset.guide = 'read.easyscholar'
    else row.dataset.provider = id
    const title = node('summary')
    title.append(icon(ChevronRight), node('span', name), node('span', '', 'rs-state'))
    row.append(title)
    row.addEventListener('toggle', () => {
      if (row.open) row.scrollIntoView({ block: 'nearest' })
    })
    group.append(row)
    if (id === container.dataset.section) {
      row.open = true
      title.focus({ preventScroll: true })
      row.scrollIntoView({ block: 'start' })
    }
    return row
  }

  // The library settings work independently of model and translation provider detection.
  const scholar = entry(section('文献库'), 'easyscholar', 'easyScholar · 期刊评级')
  const links = guideLinks([['申请 API Key', 'https://www.easyscholar.cc/console/user/open']])
  configureEasyScholar(scholar, links, lifetime.signal, secretField)
  const groups = { bots: section('Orca 助手'), engine: section('翻译引擎'), llm: section('大语言模型') }
  configureXiaoshi(entry(groups.bots, 'xiaoshi', 'Orca · 小释'), guideLinks(guides.orca.links), lifetime.signal)

  // Create stable details/summary elements synchronously, including deep links.
  // Never mount editable fields with placeholder revisions or blank credentials.
  const pending = new Map<string, HTMLDetailsElement>()
  for (const [id, guide] of Object.entries(guides)) {
    if (!guide.entry) continue
    const [group, name] = guide.entry
    const row = entry(groups[group], id, name)
    const info = node('div', '', 'rs-pending')
    info.append(guideLinks(guide.links), node('p', guide.help), node('p', '', 'rs-result'))
    row.append(info)
    pending.set(id, row)
  }

  function populate(items: Provider[]) {
    if (lifetime.signal.aborted) return
    for (const item of items) {
      const row = pending.get(item.id)
      if (!row) continue // A late probe or retry must not replace an open form.
      const info = row.querySelector<HTMLElement>('.rs-pending')!
      const focused = info.contains(document.activeElement)
      info.remove()
      row.removeAttribute('aria-busy')
      configuration(item, row, lifetime.signal)
      pending.delete(item.id)
      if (focused) row.querySelector('summary')!.focus({ preventScroll: true })
    }
  }

  function status(error?: string) {
    for (const [id, row] of pending) {
      row.setAttribute('aria-busy', String(!error))
      const state = row.querySelector<HTMLElement>('.rs-state')!
      const result = row.querySelector<HTMLElement>('.rs-result')!
      state.textContent = error ? '读取失败' : id === 'orca' ? '正在检测…' : '读取中…'
      result.textContent = error || ''
      if (error) {
        result.dataset.state = 'error'
        const retry = button('重试')
        retry.onclick = () => { void load() }
        result.append(' ', retry)
      }
    }
  }

  async function load() {
    status()
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(35000)])
    try {
      const items = await api.providerSettings(signal, populate)
      if (signal.aborted) return
      populate(items)
      if (pending.size) status('Read 服务未返回此项配置。')
    } catch (error) {
      if (!lifetime.signal.aborted) status(signal.aborted ? '读取超时，请重试。' : (error as Error).message)
    }
  }
  void load()
  return () => { lifetime.abort(); root.remove() }
}
