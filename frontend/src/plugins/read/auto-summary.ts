import { isPluginEnabled, openPlugin, openPluginSettings } from '../contract'
import { api, type AutoSummary, type Item } from './api'

// Visiting Read alone must not start Note for a library that has not opted in.
async function checkNote(signal: AbortSignal) {
  const response = await fetch('/api/note/agent/paper-status', {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  })
  if (!response.ok) throw Error('无法连接 Note。请在插件管理中检查 Note 和 Orca 是否已启动。')
  return await response.json() as { bot: 'ready' | 'missing' | 'conflict' | 'unavailable'; papers: boolean }
}

export function autoSummary(root: HTMLElement, signal: AbortSignal, items: () => Item[], refresh: () => void) {
  const control = document.createElement('button')
  control.className = 'rl-auto-summary'
  control.type = 'button'
  control.setAttribute('role', 'switch')
  control.setAttribute('aria-label', '小记自动补全')
  control.setAttribute('aria-checked', 'false')
  control.disabled = true
  control.innerHTML = '<small role="status"></small>小记自动补全' +
    '<span class="plugin-toggle" aria-hidden="true"><span class="switch-thumb"></span></span>'
  const message = control.querySelector('small')!
  let current: AutoSummary | undefined
  let visible = false, ready = false, saving = false, timer = 0, generation = 0
  let dialog: HTMLDialogElement | undefined

  function paint(state: AutoSummary) {
    current = state
    control.setAttribute('aria-checked', String(state.enabled))
    control.title = state.enabled ? '管理历史论文自动补全' : '让小记为历史论文生成中文摘要和 Note 笔记'
    message.textContent = !state.enabled ? '' : state.changed ? '小记已更换' : !state.available ? '等待小记'
      : state.activePaper ? '正在整理' : state.state === 'blocked' ? '待核对' : ''
  }

  // Read and Note do the work even when this panel is hidden. Only refresh
  // the list when the active paper or completion counter actually changes.
  async function monitor(visit = false) {
    window.clearTimeout(timer)
    if (!ready || !visible || saving || signal.aborted) return
    const attempt = ++generation
    try {
      let state = await api.autoSummary(signal)
      if (attempt !== generation || signal.aborted) return
      if (visit && state.enabled && !state.available && isPluginEnabled('note')) {
        paint(state)
        await checkNote(signal).catch(() => {})
        state = await api.autoSummary(signal)
        if (attempt !== generation || signal.aborted) return
      }
      const changed = state.enabled && (state.activePaper !== current?.activePaper ||
        state.revision !== current?.revision || state.state !== current?.state)
      paint(state)
      if (changed) refresh()
    } catch {
      if (attempt === generation && !signal.aborted) message.textContent = '检测失败'
    } finally {
      if (attempt === generation && !signal.aborted) {
        control.disabled = false
        if (visible && current?.enabled) timer = window.setTimeout(monitor, 4000)
      }
    }
  }

  function open() {
    if (dialog || saving || signal.aborted) return
    const layer = dialog = document.createElement('dialog')
    layer.className = 'rl-dialog rl-auto-prompt'
    layer.setAttribute('aria-label', '小记自动补全')
    layer.innerHTML = '<h2>小记自动补全</h2><p role="status">正在检查小记…</p>' +
      '<footer><button type="button">取消</button></footer>'
    const description = layer.querySelector('p')!
    const actions = layer.querySelector('footer')!
    const cancel = actions.querySelector('button')!
    const check = new AbortController()
    const lifetime = AbortSignal.any([signal, check.signal])
    cancel.onclick = () => layer.close()
    layer.oncancel = event => { if (saving) event.preventDefault() }
    layer.onclose = () => {
      check.abort()
      layer.remove()
      dialog = undefined
    }
    root.append(layer)
    layer.showModal()

    function action(label: string, handler: () => void, primary = true) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = label
      if (primary) button.className = 'rl-primary'
      button.onclick = handler
      actions.append(button)
    }
    function noteSettings(section: string) {
      layer.close()
      openPluginSettings(root, 'note', section)
    }
    async function save(enabled: boolean) {
      if (saving) return
      saving = true
      generation++
      actions.replaceChildren()
      description.textContent = '正在保存…'
      try {
        const result = await api.setAutoSummary(enabled, signal)
        if (signal.aborted) return
        paint({ enabled: result.enabled, available: true, changed: false })
        layer.close()
        refresh()
      } catch (error) {
        if (!signal.aborted) {
          description.textContent = (error as Error).message
          actions.append(cancel)
          action('重新检测', inspect)
        }
      } finally {
        saving = false
        void monitor()
      }
    }
    async function inspect() {
      actions.replaceChildren(cancel)
      description.textContent = '正在检查小记…'
      try {
        const state = await api.autoSummary(lifetime)
        if (lifetime.aborted) return
        paint(state)
        if (state.enabled) {
          description.textContent = (state.changed ? '小记已更换，请关闭后重新开启以确认使用新的小记。' :
            !state.available ? '小记暂未连接，可在 Note 中检查小记和新论文订阅。' : '') +
            '关闭后将停止提交后续历史论文。已提交的任务会继续，新论文订阅不受影响。'
          if (!state.available) action('查看 Note 设置', () => noteSettings('create-xiaoji'), false)
          action('关闭自动补全', () => save(false))
          return
        }
        if (!isPluginEnabled('note')) {
          description.textContent = '自动补全需要 Note 中的小记。请先启用 Note 插件。'
          action('前往插件管理', () => { layer.close(); openPlugin(root, 'note') })
          return
        }
        const note = await checkNote(lifetime)
        if (lifetime.aborted) return
        if (note.bot === 'missing') {
          description.textContent = '需要先创建小记。小记会生成中文摘要，在 Note 中保存论文笔记和引用。创建后请返回 Read 确认开启。'
          action('去 Note 创建小记', () => noteSettings('create-xiaoji'))
        } else if (note.bot !== 'ready') {
          description.textContent = note.bot === 'conflict' ? '检测到多个同名小记，请在 Orca 中核对。'
            : '小记暂不可用，请检查 Orca 连接及小记是否已暂停。'
          action('查看 Note 设置', () => noteSettings('xiaoji'))
        } else if (!note.papers) {
          description.textContent = '请先在 Note 的「小记自动化」中开启「Read 新论文摘要」，再回来开启历史论文补全。'
          action('去 Note 开启订阅', () => noteSettings('xiaoji-automation'))
        } else {
          const count = items().filter(item => item.kind === 'pdf' && !item.deleted && !item.noteState).length
          description.textContent = '小记将为尚未整理的论文生成中文摘要，保留原文摘要，并在 Note 的「论文」和「引用」目录保存笔记和引用。' +
            (count ? '当前有 ' + count + ' 篇论文尚未交给小记。' : '当前没有待自动补全的论文。') +
            '已整理的论文不会重复提交。如需补充引用，请在「补全论文信息」中勾选小记。' +
            '论文内容将发送给小记使用的模型，可能产生费用。'
          action('开启自动补全', () => save(true))
        }
      } catch (error) {
        if (lifetime.aborted) return
        description.textContent = (error as Error).name === 'TimeoutError' ? '检测小记超时，请检查 Note 和 Orca。' : (error as Error).message
        action('重新检测', inspect)
      }
    }
    void inspect()
  }
  control.onclick = open
  signal.addEventListener('abort', () => { window.clearTimeout(timer); dialog?.close() }, { once: true })
  return {
    control,
    ready() { ready = true; void monitor(true) },
    visibility(value: boolean) { visible = value; generation++; void monitor(true) },
  }
}
