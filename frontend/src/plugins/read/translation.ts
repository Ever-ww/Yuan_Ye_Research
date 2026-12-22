import { ArrowRight, Bot, Check, Copy, Languages, Pin, PinOff, X, createElement, type IconNode } from 'lucide'
import { openPluginSettings } from '../contract'
import { botDestination } from '../../shared/orca'
import type { ProviderSummary as Provider } from '../../shared/translation'
import { api, catalog } from './api'
import { openBotSetup } from './bot-setup'
import { createLiveControls, refreshLive } from './orca-live'
import './translation.css'

const languages: Record<string, string> = {
  auto: '自动检测', en: '英语', zh: '简体中文', ja: '日语', ko: '韩语', de: '德语', fr: '法语',
  es: '西班牙语', pt: '葡萄牙语', it: '意大利语', ru: '俄语', ar: '阿拉伯语', nl: '荷兰语',
}

function icon(node: IconNode, size = 17) {
  return createElement(node, { width: size, height: size, 'stroke-width': 1.7, 'aria-hidden': 'true' })
}

const preferenceKey = 'yy.read.translation.v1'

function readPreference() {
  try {
    const value = JSON.parse(localStorage.getItem(preferenceKey) ?? 'null')
    if (typeof value?.id === 'string' && typeof value.model === 'string') {
      return { id: String(value.id), model: String(value.model) }
    }
  } catch { /* Preferences are optional in private windows. */ }
}

export function createTranslation(root: HTMLElement, paperId: string, collapse: () => void) {
  const life = new AbortController()
  const { signal } = life
  const context = { paperId, contextId: crypto.randomUUID().replaceAll('-', '') }
  let usedContext = false
  let creating = false
  let request: AbortController | undefined
  let providers: Provider[] = []
  let provider: Provider | undefined
  let kind: Provider['kind'] = 'engine'
  let pickedService = false
  let pinned = false
  let size = 18
  let original = ''
  let translated = ''
  let selectionPage = 0
  let loading = true
  const remembered = new Map<string, string>()
  const approved = new Map<string, string>()
  root.innerHTML = `
    <header>
      <div class="rt-title"><strong>划词翻译</strong><span class="rt-live" data-guide="read-live" hidden></span></div>
      <button title="收起划词翻译" aria-label="收起划词翻译"></button>
    </header>
    <div class="rt-options" data-guide="read-providers">
      <div class="rt-langs"><select aria-label="源语言"></select><select aria-label="目标语言"></select></div>
      <div class="rt-picker">
        <div class="rt-kinds"><button>翻译引擎</button><button>大语言模型</button></div>
        <select aria-label="翻译服务"></select>
      </div>
      <select aria-label="翻译模型" hidden></select>
      <small class="rt-note"></small>
    </div>
    <div class="rt-sections">
      <section>
        <div class="rt-line" data-guide="read-pin"><strong>译文</strong><button class="rt-pin" disabled>固定译文</button>
          <button aria-label="复制译文" title="复制译文" disabled></button>
        </div>
        <div class="rt-scroll" aria-live="polite">
          <p class="rt-output" dir="auto"></p>
          <div class="rt-message"></div><button class="rt-retry" hidden>重试</button>
          <button class="rt-approve" hidden></button>
        </div>
        <div class="rt-size"><button aria-label="缩小译文字号">A−</button><span>18</span><button aria-label="放大译文字号">A+</button></div>
      </section>
      <div class="rt-handle" role="separator" tabindex="0" aria-label="调整译文和原文的高度" aria-orientation="horizontal" aria-valuemin="25" aria-valuemax="75" aria-valuenow="50"></div>
      <section>
        <div class="rt-line"><strong>原文</strong><span></span><button aria-label="复制原文" title="复制原文" disabled></button></div>
        <div class="rt-scroll"><p class="rt-input" dir="auto"></p></div>
      </section>
    </div>`
  const el = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!
  const [source, target, service, model] = root.querySelectorAll('select')
  const [machine, llm] = root.querySelectorAll<HTMLButtonElement>('.rt-kinds button')
  service.dataset.guide = 'read-service'
  llm.dataset.guide = 'read-llm'
  const [smaller, larger] = root.querySelectorAll<HTMLButtonElement>('.rt-size button')
  const [pin, copyOutput, copyInput] = root.querySelectorAll<HTMLButtonElement>('.rt-line button')
  const note = el('.rt-note')
  const live = createLiveControls(el('.rt-live'), signal)
  el('.rt-options').append(live.feedback)
  const output = el('.rt-output')
  const input = el('.rt-input')
  const message = el('.rt-message')
  const retry = el<HTMLButtonElement>('.rt-retry')
  const approve = el<HTMLButtonElement>('.rt-approve')
  const handle = el('.rt-handle')
  const sections = el('.rt-sections')
  el('header strong').prepend(icon(Languages, 20))
  const hide = el('header > button')
  hide.append(icon(X, 18))
  hide.onclick = collapse
  source.after(icon(ArrowRight))
  for (const [code, name] of Object.entries(languages)) {
    source.add(new Option(name, code))
    if (code !== 'auto') target.add(new Option(name, code))
  }
  source.value = 'auto'
  target.value = 'zh'
  pin.prepend(icon(Pin, 15))
  function bindCopy(button: HTMLButtonElement, text: () => string) {
    button.append(icon(Copy))
    let timer: number
    button.onclick = async () => {
      try {
        await navigator.clipboard.writeText(text())
        button.replaceChildren(icon(Check))
      } catch { button.textContent = '请手动复制' }
      clearTimeout(timer)
      timer = window.setTimeout(() => button.replaceChildren(icon(Copy)), 1400)
    }
    signal.addEventListener('abort', () => clearTimeout(timer))
  }
  bindCopy(copyOutput, () => translated)
  bindCopy(copyInput, () => original)

  function hint(text: string, canRetry = false) {
    approve.hidden = true
    message.textContent = text
    retry.textContent = '重试'
    retry.hidden = !canRetry
  }

  function unconfigured() {
    hint(provider?.id === 'orca' ? provider.botHint || '请先启动 Orca，再点击上方「去配置」重新检测。'
      : '当前服务未配置。点击上方「去配置」填写所需信息。')
  }

  async function translate() {
    request?.abort()
    translated = output.textContent = ''
    output.parentElement!.scrollTop = 0
    copyOutput.disabled = true
    if (loading) return
    if (!original) return hint('在论文中选取文字后，这里会显示译文。')
    if (!provider?.configured) return unconfigured()
    if (source.value === target.value) return hint('请选择不同的源语言和目标语言。')
    if (Array.from(original).length > 5000) return hint('选段超过 5000 字，请缩短后再试。')
    const orca = provider.id === 'orca'
    if ((orca || !provider.local) && approved.get(provider.id) !== approvalKey(provider)) {
      if (orca) {
        const mode = provider.botMode === 'native' ? 'Orca 原生 Bot「小译」'
          : 'YY 内置小译（通过 Orca 专用聊天，首次使用会创建本机文件夹工作区）'
        hint('将当前选段发给' + mode + '。' + botDestination(provider, '小译') +
          '。仅授权本标签发送。重开同篇论文或换翻译方向会沿用对话，换小译、Agent 或模型则单独对话。Orca 保留对话记录，模型服务可能计费。')
      } else if (provider.kind === 'llm') {
        hint('本标签会将选段和同篇近期的原文、译文发给 ' + provider.name +
          '，用于统一术语。模型服务可能计费，关闭标签后授权失效。')
      } else {
        hint('本标签内的选段将发给外部服务 ' + provider.name + '，可能产生费用。关闭标签后授权失效。')
      }
      approve.textContent = '允许并翻译'
      approve.hidden = false
      return
    }
    hint('正在翻译…')
    const controller = new AbortController()
    request = controller
    const scroll = output.parentElement!
    function resetPreview() {
      output.removeAttribute('data-streaming')
      scroll.removeAttribute('aria-busy')
      if (!translated) output.textContent = ''
    }
    controller.signal.addEventListener('abort', resetPreview, { once: true })
    try {
      if (orca) {
        await live.ready()
        if (controller.signal.aborted || signal.aborted) return
      }
      if (provider.kind === 'llm') usedContext = true
      const result = await api.translate({
        ...(provider.kind === 'llm' ? context : {}),
        provider: provider.id, revision: provider.revision, model: activeModel(provider),
        text: original, source: source.value, target: target.value,
      }, controller.signal, delta => {
        if (!delta || controller.signal.aborted) return
        const atEnd = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 24
        if (!output.hasAttribute('data-streaming')) {
          hint('')
          output.dataset.streaming = 'true'
          scroll.setAttribute('aria-busy', 'true')
        }
        output.append(delta)
        if (atEnd) scroll.scrollTop = scroll.scrollHeight
      })
      if (controller.signal.aborted) return
      hint('')
      translated = output.textContent = result.text
      copyOutput.disabled = false
    } catch (error) {
      if (!controller.signal.aborted) hint((error as Error).message, true)
    } finally {
      controller.signal.removeEventListener('abort', resetPreview)
      if (orca) void refreshLive()
      if (request === controller) {
        resetPreview()
        request = undefined
      }
    }
  }

  function chooseService(submit = true) {
    provider = providers.find(p => p.id === service.value)
    live.show(provider?.id === 'orca' && provider.configured && (provider.botMode === 'native' || provider.botMode === 'builtin'))
    if (!provider) return
    remembered.set(kind, provider.id)
    const orca = provider.id === 'orca'
    model.hidden = kind === 'engine' || orca
    model.replaceChildren(...(orca ? [] : provider.models.map(name => new Option(name, name))))
    if (!model.options.length && !model.hidden) model.add(new Option('未配置模型', ''))
    const saved = remembered.get(provider.id)
    if (saved && provider.models.includes(saved)) model.value = saved
    note.hidden = orca && provider.configured && provider.botMode === 'native'
    note.replaceChildren()
    if (!note.hidden) {
      const settings = document.createElement('button')
      settings.type = 'button'
      settings.textContent = provider.configured ? '管理配置' : '去配置'
      settings.onclick = () => openPluginSettings(root, 'read', service.value)
      const status = orca ? (provider.configured ? 'YY 内置小译' : '暂不可用')
        : !provider.configured ? '未配置' : provider.kind === 'llm'
          ? (provider.local ? '本机模型' : '外部模型') + ' · 同篇上下文'
          : provider.local ? '本机服务' : '外部服务 · 仅发送选段'
      note.append(status, settings)
    }
    if (orca && provider.configured && provider.botMode === 'builtin') {
      const create = document.createElement('button')
      create.type = 'button'
      create.className = 'rt-create-bot'
      create.append(icon(Bot, 15), '创建 Bot')
      create.setAttribute('aria-haspopup', 'dialog')
      create.onclick = async () => {
        if (creating || !provider || signal.aborted) return
        creating = true
        try {
          const connected = await openBotSetup(root, provider, signal)
          if (signal.aborted) return
          if (connected && provider?.id === 'orca' && provider.botMode === 'native') {
            approved.delete('orca')
            service.focus({ preventScroll: true })
            if (translated) {
              hint('已连接原生小译。上方保留的是上次译文。')
            } else if (!pinned) {
              // Show first-use consent for the new recipient. Creation never sends a selection.
              if (original) void translate()
              else hint('已连接原生小译。选取论文中的文字即可翻译。')
            }
          }
        } finally { creating = false }
      }
      note.append(create)
    }
    if (submit) void translate()
  }

  function preferred(list: Provider[]) {
    return list.find(p => p.configured && p.id === 'orca') ?? list.find(p => p.configured && p.local) ?? list.find(p => p.configured)
  }

  function renderServices() {
    // Sort a copy so clearing a profile restores its original position.
    const list = providers.filter(p => p.kind === kind)
      .sort((a, b) => Number(b.configured) - Number(a.configured))
    service.replaceChildren(...list.map(p => new Option(p.name + (p.configured ? '' : ' · 未配置'), p.id)))
    service.value = remembered.get(kind) ?? preferred(list)?.id ?? list[0]?.id ?? ''
  }

  function chooseKind(next: Provider['kind'], submit = true) {
    kind = next
    machine.setAttribute('aria-pressed', String(kind === 'engine'))
    llm.setAttribute('aria-pressed', String(kind === 'llm'))
    renderServices()
    chooseService(submit)
  }
  async function initialize() {
    loading = true
    try {
      let list = catalog.snapshot()
      if (!list) {
        hint('在论文中选取文字后，这里会显示译文。')
        await catalog.load()
        list = catalog.snapshot()
      }
      if (signal.aborted) return
      if (!list) throw new Error('无法读取翻译服务，请重试。')
      providers = list
      loading = false
      const saved = readPreference()
      const previous = saved && list.find(p => p.id === saved.id)
      if (!pickedService && previous && saved) {
        pickedService = true
        kind = previous.kind
        remembered.set(kind, previous.id)
        if (previous.models.includes(saved.model)) remembered.set(previous.id, saved.model)
      }
      chooseKind(pickedService ? kind : preferred(providers)?.kind ?? 'engine')
    } catch (error) {
      if (!signal.aborted) hint((error as Error).message, true)
    }
  }
  retry.onclick = () => loading ? void initialize() : void translate()
  function rememberChoice() {
    pickedService = true
    if (!provider) return
    // Persist only the explicit selection. Consent and history belong to this paper.
    try {
      localStorage.setItem(preferenceKey, JSON.stringify({ id: provider.id, model: model.value }))
    } catch { /* The current tab still works when storage is blocked. */ }
  }
  function activeModel(service: Provider) {
    return service.id === 'orca' ? service.models[0] || 'default' : model.value
  }
  function approvalKey(service: Provider) {
    return JSON.stringify([service.revision, service.botMode, service.agent, activeModel(service)])
  }
  let approving = false
  approve.onclick = async () => {
    if (!provider || approving) return
    if (provider.id === 'orca') {
      const active = provider, text = original, page = selectionPage, from = source.value, to = target.value
      approving = approve.disabled = true
      // Sending a passage and pairing a live viewer are independent decisions.
      // Wait for an explicit plug action, without opening a mode picker here.
      try { await live.ready() } finally { approving = approve.disabled = false }
      if (signal.aborted || provider !== active || original !== text || selectionPage !== page ||
          source.value !== from || target.value !== to || approve.hidden || pinned ||
          !root.getClientRects().length || document.hidden) return
    }
    approved.set(provider.id, approvalKey(provider))
    void translate()
  }
  machine.onclick = () => { if (kind !== 'engine') chooseKind('engine'); rememberChoice() }
  llm.onclick = () => { if (kind !== 'llm') chooseKind('llm'); rememberChoice() }
  source.onchange = target.onchange = () => void translate()
  service.onchange = () => { chooseService(); rememberChoice() }
  model.onchange = () => {
    rememberChoice()
    if (provider) remembered.set(provider.id, model.value)
    void translate()
  }
  // Changing credentials must not submit text from background papers or replace a pinned result.
  catalog.addEventListener('change', event => {
    const next = (event as CustomEvent<Provider>).detail
    const index = providers.findIndex(p => p.id === next.id)
    if (index < 0) return
    const previous = providers[index]
    providers[index] = next
    if (next.id === 'orca' && previous.configured === next.configured && previous.botHint === next.botHint &&
      approvalKey(previous) === approvalKey(next)) return
    approved.delete(next.id)
    if (next.id === 'orca' && next.configured && !pickedService && !pinned && !original) {
      remembered.set(next.kind, next.id)
      return chooseKind(next.kind, false)
    }
    if (next.kind === kind) renderServices()
    if (provider?.id !== next.id) return
    request?.abort()
    chooseService(false)
    if ((pinned || creating) && translated) return
    if (!original) return hint('在论文中选取文字后，这里会显示译文。')
    if (!next.configured) return unconfigured()
    hint('配置已更新。', true)
    retry.textContent = '翻译当前选段'
  }, { signal })
  pin.onclick = () => {
    pinned = !pinned
    pin.setAttribute('aria-pressed', String(pinned))
    pin.replaceChildren(icon(pinned ? PinOff : Pin, 15), pinned ? '取消固定' : '固定译文')
    for (const control of [source, target, machine, llm, service, model]) control.disabled = pinned
  }

  function resizeFont(delta: number) {
    size = Math.max(12, Math.min(32, size + delta))
    output.style.fontSize = size + 'px'
    el('.rt-size span').textContent = String(size)
    smaller.disabled = size === 12
    larger.disabled = size === 32
  }
  smaller.onclick = () => resizeFont(-1)
  larger.onclick = () => resizeFont(1)
  function split(percent: number) {
    const ratio = Math.min(75, Math.max(25, Math.round(percent)))
    sections.style.setProperty('--rt-split', ratio + '%')
    handle.setAttribute('aria-valuenow', String(ratio))
  }
  handle.onpointerdown = event => {
    event.preventDefault()
    handle.setPointerCapture(event.pointerId)
  }
  handle.onpointermove = event => {
    if (!handle.hasPointerCapture(event.pointerId)) return
    const rect = sections.getBoundingClientRect()
    split((event.clientY - rect.top) * 100 / rect.height)
  }
  handle.ondblclick = () => split(50)
  handle.onkeydown = event => {
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    split(Number(handle.getAttribute('aria-valuenow')) + (event.key === 'ArrowUp' ? -5 : 5))
  }
  void initialize()
  return {
    receive(text: string, page: number) {
      if (signal.aborted || pinned || !text.trim()) return false
      if (selectionPage === page && original === text.trim()) return true
      selectionPage = page
      original = input.textContent = text.trim()
      input.parentElement!.scrollTop = 0
      el('.rt-line span').textContent = '第 ' + page + ' 页'
      pin.disabled = copyInput.disabled = false
      void translate()
      return true
    },
    destroy({ closeContext }: { closeContext: boolean }) {
      life.abort()
      request?.abort()
      if (usedContext && closeContext) void api.closeContext(context).catch(() => { /* Bounded server cache. */ })
    },
  }
}
