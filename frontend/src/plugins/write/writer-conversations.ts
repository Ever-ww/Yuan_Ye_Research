import { Check, MessagesSquare, Plus } from 'lucide'
import { api, ask, button, div, el, get, icon, pathOf, popover, set } from './ui'
import './writer-conversations.css'

type Conversation = { id: string; title: string }

function valid(item: Conversation) {
  return typeof item?.id === 'string' && item.id.trim() !== '' && typeof item.title === 'string'
}

export function createConversations(
  projectId: string,
  signal: AbortSignal,
  onSelect: () => void | Promise<void>,
  busy: (value: boolean) => void,
  activity: (id: string) => string,
) {
  const path = pathOf(projectId) + '/conversations'
  const create = button('新对话', Plus, () => choose())
  create.append(el('span','','新对话'))
  const switcher = button('切换对话', MessagesSquare, open)
  switcher.setAttribute('aria-haspopup', 'menu')
  switcher.setAttribute('aria-expanded', 'false')
  const root = div('wa-conversations', create, switcher)
  let botId = '', generation = 0, locked = false, changing = false
  let items: Conversation[] = []
  let current: Conversation | undefined
  let binding: { botId: string; id?: string } | undefined
  let menu: HTMLElement | undefined
  let refreshMenu: (() => void) | undefined
  const key = () => 'writer-conversation.' + JSON.stringify([projectId, botId])
  const close = () => menu?.remove()
  signal.addEventListener('abort', close, { once: true })

  // A different browser tab can change the shared preference at any time.
  // Keep our own destination across checks, temporary outages and page reloads.
  function remembered() {
    if (binding?.botId === botId) return binding.id ?? 'default'
    try { return sessionStorage.getItem('yy.write.' + key()) } catch { return null }
  }

  function bind(item?: Conversation) {
    current = item
    binding = { botId, id: item?.id }
    try { sessionStorage.setItem('yy.write.' + key(), item?.id ?? 'default') } catch { /* optional */ }
  }

  function update() {
    root.hidden = !current
    create.disabled = switcher.disabled = !current || locked || changing
    if (switcher.disabled) close()
    switcher.title = current ? '切换对话 · ' + current.title : '切换对话'
    refreshMenu?.()
  }

  // A newer Bot check can supersede either a read or a pending creation.
  async function latest<T>(seq: number, request: Promise<T>) {
    try {
      return await request
    } catch (error) {
      if (seq === generation && !signal.aborted) throw error
    }
  }

  async function load(id: string, supported: boolean, pinned: () => boolean = () => false) {
    const seq = ++generation
    botId = id
    current = undefined
    items = []
    update()
    if (!id || signal.aborted) return
    function checkBinding() {
      if (pinned() && binding && (binding.botId !== id || !!binding.id !== supported))
        throw Error('小编或对话服务已变化。请恢复原服务后重新检测，或先清空草稿和队列。')
    }
    checkBinding()
    const list = supported
      ? await latest(seq, api<Conversation[]>(path + '?botId=' + encodeURIComponent(id), undefined, 'GET', signal))
      : []
    if (seq !== generation || signal.aborted) return
    // A supported server always returns at least the original project conversation.
    if (!Array.isArray(list) || (supported && !list.length) || !list.every(valid))
      throw Error('无法读取小编对话，请重新检测小编。')
    const prior = remembered()
    const saved = prior ?? get<string>(key(), '')
    const match = list.find(item => item.id === saved)
    if (prior && !match && (supported || prior !== 'default')) {
      if (pinned()) throw Error('原对话不可用。请恢复原对话后重新检测，或先清空草稿和队列。')
      const next = supported ? '本项目最近的对话' : '旧版服务的默认对话'
      const confirmed = await ask('原对话不可用', null, '是否切换到' + next + '？', '切换对话')
      if (seq !== generation || signal.aborted) return
      if (!confirmed || pinned()) throw Error('未切换对话，请恢复原对话后重新检测小编。')
    }
    checkBinding()
    items = list
    bind(match ?? items[0])
    update()
  }

  async function choose(item?: Conversation, from?: {action: 'branch' | 'rewind'; messageId: string}) {
    if (!current || create.disabled || item === current || signal.aborted || (item && !items.includes(item))) return false
    const seq = generation
    changing = true
    update()
    busy(true)
    try {
      const body = from ? { botId, conversationId: current.id, ...from } : { botId }
      const next = item ?? await latest(seq, api<Conversation>(path, body, 'POST', signal))
      if (seq !== generation || signal.aborted) return false
      if (!next || !valid(next) || (!item && items.some(known => known.id === next.id)))
        throw Error('未能确认新对话，请重新检测小编。')
      if (!item) items.unshift(next)
      bind(next)
      set(key(), next.id)
      await onSelect()
      return !signal.aborted && seq === generation
    } finally {
      changing = false
      update()
      busy(false)
    }
  }

  function open() {
    if (menu) return close()
    if (!current || switcher.disabled || signal.aborted) return
    const pop = menu = popover(root, switcher, 'wa-conversation-menu', 'start')
    pop.setAttribute('role', 'menu')
    pop.setAttribute('aria-label', '项目对话')
    switcher.setAttribute('aria-expanded', 'true')
    pop.append(div('wa-menu-title', '项目对话'))
    // Keep keyboard focus and row order stable while background turns finish.
    const listed = items.slice()
    const rows = listed.map(item => {
      const row = button(item.title || '新对话', undefined, () => {
        close()
        return choose(item)
      })
      row.tabIndex = -1
      row.setAttribute('role', 'menuitemradio')
      row.setAttribute('aria-checked', String(item === current))
      row.replaceChildren(el('span'), el('small'))
      if (item === current) row.append(icon(Check, 15))
      pop.append(row)
      return row
    })
    refreshMenu = () => listed.forEach((item, index) => {
      const row = rows[index]
      const state = activity(item.id)
      row.title = item.title || '新对话'
      row.setAttribute('aria-label', row.title)
      row.setAttribute('aria-description', state)
      row.children[0].textContent = row.title
      row.children[1].textContent = state
    })
    refreshMenu()
    function focus(index: number) {
      const row = rows[(index + rows.length) % rows.length]
      row.focus({ preventScroll: true })
      row.scrollIntoView({ block: 'nearest' })
    }
    pop.onkeydown = e => {
      const i = rows.indexOf(document.activeElement as HTMLButtonElement)
      switch (e.key) {
        case 'ArrowUp': focus(i - 1); break
        case 'ArrowDown': focus(i + 1); break
        case 'Home': focus(0); break
        case 'End': focus(rows.length - 1); break
        case 'Tab':
          close()
          switcher.focus({ preventScroll: true })
          return
        default: return
      }
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('resize', close)
    pop.addEventListener('dismiss', () => {
      menu = undefined
      refreshMenu = undefined
      window.removeEventListener('resize', close)
      switcher.setAttribute('aria-expanded', 'false')
      if (document.activeElement === document.body) switcher.focus({ preventScroll: true })
    })
    queueMicrotask(() => { if (pop.isConnected && current) focus(listed.indexOf(current)) })
  }

  function sent(instruction: string, id?: string) {
    const owner = items.find(item => item.id === id)
    if (!owner) return
    if (!owner.title || owner.title === '新对话') {
      // Match assistant_history._title, including non-BMP characters.
      const text = [...instruction.trim().replace(/\s+/g, ' ')]
      owner.title = text.length > 32 ? text.slice(0, 32).join('') + '…' : text.join('') || '新对话'
    }
    items = [owner, ...items.filter(item => item !== owner)]
    update()
  }

  update()
  return {
    root, load, sent,
    fresh: () => choose(),
    select(id: string) {
      const item = items.find(item => item.id === id)
      if (item) return choose(item)
    },
    fork: (action: 'branch' | 'rewind', messageId: string) => choose(undefined, {action, messageId}),
    selected: () => current?.id,
    disable(value: boolean) { locked = value; update() },
  }
}
