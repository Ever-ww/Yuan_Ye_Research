import { Pencil, RefreshCw, Settings2, createElement } from 'lucide'
import { openPluginSettings } from '../contract'
import { request, type Item } from './api'
import { badges, ratingChanges, type Rating } from './ratings'

function action(label: string, glyph: typeof Pencil) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'rl-icon'
  button.setAttribute('aria-label', label)
  button.title = label
  button.append(createElement(glyph, { 'aria-hidden': 'true' }))
  return button
}

export function createRatingPanel(
  signal: AbortSignal, get: (id: string) => Item | undefined,
  publish: (id: string, data: Rating) => void, refresh: () => Promise<void>,
) {
  const queued = new Set<string>()
  const pending = new Set<string>()
  const errors = new Map<string, string>()
  const attempted = new Set<string>()
  let running = false
  let generation = 0
  let selected = ''
  let visible = false
  let timer = 0
  const section = document.createElement('section')
  section.className = 'rl-rating'
  section.setAttribute('aria-label', '期刊评级')
  section.innerHTML = `
    <header><h3>期刊评级</h3></header>
    <div class="rl-venue"></div>
    <div class="rl-metrics"></div>
    <div class="rl-source"></div>
    <form>
      <input type="text" maxlength="512" placeholder="期刊、会议名称或 DOI（可选）" aria-label="期刊、会议名称或 DOI" autocomplete="off">
      <small>留空时从 PDF 识别发表来源。仅向 Crossref 发送 DOI，向 easyScholar 发送刊名或会议名。</small>
      <div><button type="button">取消</button><button class="rl-primary" type="submit">查询评级</button></div>
    </form>
    <p role="status"></p>
    <button type="button" class="rl-configure">配置 easyScholar</button>`
  const header = section.querySelector('header')!
  const edit = action('更正发表来源', Pencil)
  const reload = action('刷新期刊评级', RefreshCw)
  const settings = action('期刊评级设置', Settings2)
  header.append(edit, reload, settings)
  const lookup = document.createElement('button')
  lookup.type = 'button'
  lookup.className = 'rl-configure'
  lookup.textContent = '查询评级'
  lookup.onclick = () => void query(selected, {})
  section.append(lookup)
  const configure = section.querySelector<HTMLButtonElement>('.rl-configure')!
  const venue = section.querySelector<HTMLElement>('.rl-venue')!
  const metrics = section.querySelector<HTMLElement>('.rl-metrics')!
  const source = section.querySelector<HTMLElement>('.rl-source')!
  const form = section.querySelector('form')!
  const input = form.querySelector('input')!
  const [cancel, submit] = form.querySelectorAll('button')
  const status = section.querySelector('p')!
  let editing = false

  function draw() {
    const data = get(selected)?.rating
    const busy = pending.has(selected) || queued.has(selected)
    const configured = !!data?.configured
    const error = errors.get(selected)
    settings.hidden = !configured
    configure.hidden = configured
    edit.hidden = !configured || !data?.publication || editing
    reload.hidden = edit.hidden || !data?.checked
    lookup.hidden = edit.hidden || !!data?.checked || busy
    edit.disabled = reload.disabled = input.disabled = cancel.disabled = submit.disabled = busy
    form.hidden = !configured || (!!data?.publication && !editing)
    cancel.hidden = !editing
    venue.textContent = [data?.publication, data?.doi].filter(Boolean).join('\n')
    metrics.replaceChildren()
    if (data?.metrics?.length) metrics.append(badges(data))
    const stamp = data?.checked && new Date(data.checked).toLocaleDateString('zh-CN')
    source.textContent = stamp ? 'easyScholar · ' + stamp + ' 查询' + (data.stale ? ' · 待更新' : '') : ''
    status.classList.toggle('rl-danger', !!error)
    status.textContent = pending.has(selected) ? '正在查询期刊评级…' : queued.has(selected) ? '等待查询…' :
      error || (!configured ? '填写 API Key 后可查询分区、影响因子等指标。' :
      data?.checked && !data.metrics?.length ? '没有可显示的评级，请核对发表来源或账号权限。' : '')
  }

  async function query(id: string, body: { automatic?: boolean; refresh?: boolean; publication?: string; doi?: string }) {
    const item = get(id)
    const revision = item?.rating?.revision
    if (!item?.rating?.configured || item.deleted || pending.has(id) || signal.aborted) return
    const current = generation
    queued.delete(id)
    attempted.add(id)
    pending.add(id)
    errors.delete(id)
    if (selected === id) draw()
    try {
      const result = await request<Rating>('/items/' + encodeURIComponent(id) + '/rating', signal, { revision, ...body })
      if (signal.aborted || current !== generation || get(id)?.rating?.revision !== revision) return
      if (selected === id) { editing = false; input.value = '' }
      publish(id, result)
    } catch (error) {
      if (!signal.aborted && current === generation) errors.set(id, (error as Error).message)
    } finally {
      if (current === generation) {
        pending.delete(id)
        if (selected === id && !signal.aborted) draw()
      }
    }
  }

  // Keep multi-file imports sequential. Manual queries can still be sent while a batch runs.
  async function schedule(ids: string[]) {
    for (const id of ids) {
      const data = get(id)?.rating
      if (data?.automatic && (!data.checked || data.stale) && !attempted.has(id)) queued.add(id)
    }
    if (running || signal.aborted) return
    running = true
    try {
      for (const id of queued) {
        queued.delete(id)
        if (signal.aborted) break
        await query(id, { automatic: true })
      }
    } finally { running = false }
  }

  function auto() {
    window.clearTimeout(timer)
    if (!visible || !selected || document.hidden || !get(selected)?.rating?.automatic || get(selected)?.inspected === false) return
    timer = window.setTimeout(() => {
      if (!editing && !input.value && document.activeElement !== input) void schedule([selected])
    }, 400)
  }
  settings.onclick = configure.onclick = () => openPluginSettings(section, 'read', 'easyscholar')
  edit.onclick = () => {
    editing = true
    input.value = get(selected)?.rating?.publication || ''
    draw()
    input.select()
  }
  cancel.onclick = () => { editing = false; errors.delete(selected); draw(); edit.focus() }
  reload.onclick = () => void query(selected, { refresh: true })
  form.onsubmit = event => {
    event.preventDefault()
    const value = input.value.trim()
    const isDoi = /^(?:doi\s*[:：]|10\.\d+\/|https?:\/\/(?:dx\.)?doi\.org\/)/i.test(value)
    void query(selected, isDoi ? { doi: value } : { publication: value })
  }
  ratingChanges.addEventListener('change', event => {
    generation++
    queued.clear()
    pending.clear()
    errors.clear()
    attempted.clear()
    // A display-only change or deliberate clear must not spend API quota.
    if (selected && ['clear-cache', 'display'].includes((event as CustomEvent).detail)) attempted.add(selected)
    void refresh()
  }, { signal })
  signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true })
  document.addEventListener('visibilitychange', auto, { signal })
  return {
    section, schedule,
    reserve(ids: string[]) {
      for (const id of ids) { attempted.add(id); queued.delete(id) }
    },
    async lookup(id: string) {
      if (pending.has(id)) return '已有评级查询正在进行'
      const data = get(id)?.rating
      if (!data?.configured) return '尚未配置 easyScholar'
      if (!data.checked || data.stale) await query(id, {})
      return errors.get(id) || (get(id)?.rating?.metrics?.length ? '' : '暂无评级，请核对发表来源')
    },
    visibility(show: boolean) { visible = show; auto() },
    select(id: string) {
      if (id !== selected) {
        selected = id
        editing = false
        input.value = ''
      }
      if (id) draw()
      auto()
    },
  }
}
