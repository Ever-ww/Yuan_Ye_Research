import { createElement, X, type IconNode } from 'lucide'

export const base = '/api/write'
export type Project = {
  id: string
  name: string
  main: string
  revision: string
  modified: string
  kind: 'project' | 'folder'
  parentId: string | null
  favorite: boolean
  deleted: boolean
  recoveryPending?: boolean
  recoveryDetail?: string
  recoveryCanCompare?: boolean
}
export type Entry = { path: string; kind: 'file' | 'folder'; size: number; hash?: string }
export type Reference = {
  text: string
  path?: string
  start?: number
  end?: number
  page?: number
  line?: number
  endLine?: number
  column?: number
  revision?: string
}
export const pathOf = (id: string) => '/projects/' + encodeURIComponent(id)
export async function request(path: string, body?: object, method = 'POST', signal?: AbortSignal) {
  const form = body instanceof FormData
  const response = await fetch(base + path, {
    cache: 'no-store',
    signal,
    redirect: 'error',
    method: body ? method : 'GET',
    headers: body ? { 'X-YY-Action': '1', ...(!form ? { 'Content-Type': 'application/json' } : {}) } : {},
    body: body ? (form ? body : JSON.stringify(body)) : undefined,
  })
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw Object.assign(new Error(
      typeof error?.detail === 'string'
        ? error.detail
        : response.status === 404
          ? '未找到 Write 接口，请更新并重启 YY 后台。'
          : 'Write 请求失败，请重试。',
    ), {status:response.status})
  }
  return response
}
export async function api<T>(path: string, body?: object, method = 'POST', signal?: AbortSignal): Promise<T> {
  const res = await request(path, body, method, signal)
  if (!res.headers.get('content-type')?.includes('application/json'))
    throw new Error('请重启 YY 以加载 Write 服务。')
  return res.json()
}

export function form(data: Record<string, string | File>) {
  const result = new FormData()
  for (const [key, value] of Object.entries(data)) result.set(key, value)
  return result
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
  const node = document.createElement(tag)
  node.className = cls
  if (text) node.textContent = text
  return node
}
export const div = (cls = '', ...content: (Node | string)[]) => {
  const d = el('div', cls)
  d.append(...content)
  return d
}
export function icon(shape: IconNode, size = 16) {
  return createElement(shape, { width: size, height: size, 'stroke-width': 1.7, 'aria-hidden': 'true' })
}
export function notify(error: unknown) {
  if (error instanceof DOMException && error.name === 'AbortError') return
  const root = document.querySelector('dialog:modal.ww') || document.querySelector('.ww-root') || document.body
  root.querySelector('.ww-toast')?.remove()
  const message = div('ww-toast', error instanceof Error ? error.message : String(error))
  message.setAttribute('role', 'status')
  root.append(message)
  window.setTimeout(() => message.remove(), 4600)
}
export function run(action: () => unknown) {
  void Promise.resolve().then(action).catch(notify)
}
export function button(title: string, shape?: IconNode, action?: () => unknown, label = false, cls = '') {
  const b = el('button', cls)
  b.type = 'button'
  b.title = title
  b.setAttribute('aria-label', title)
  if (shape) b.append(icon(shape))
  if (label || !shape) b.append(title)
  if (action) b.onclick = () => run(action)
  return b
}
export function link(text: string, url: string, cls = '') {
  const a = el('a', cls, text)
  a.href = url
  a.target = '_blank'
  a.rel = 'noreferrer'
  return a
}
export function field(placeholder: string, value = '') {
  const f = el('input')
  f.placeholder = placeholder
  f.setAttribute('aria-label', placeholder)
  f.value = value
  return f
}
export function select(title: string, options: [string, string][], value?: string) {
  const s = el('select')
  s.setAttribute('aria-label', title)
  for (const [id, label] of options) s.add(new Option(label, id))
  if (value !== undefined) s.value = value
  return s
}
export function label(title: string, input: HTMLElement) {
  const l = el('label', 'ww-label', title)
  l.append(input)
  return l
}
export function dialog(title: string, cls = '') {
  const d = el('dialog', 'ww ww-dialog ' + cls)
  d.setAttribute('aria-label', title)
  const close = () => d.close()
  const body = div('ww-body'),
    foot = div('ww-foot')
  d.append(div('ww-header', el('strong', '', title), button('关闭', X, close)), body, foot)
  // Write settings can open a dialog while another plugin hides the Write panel.
  const root = document.querySelector('.ww-root')
  const parent = root && !root.closest('[hidden]') ? root : document.body
  parent.append(d)
  d.onclose = () => d.remove()
  d.onclick = (e) => {
    if (e.target !== d) return
    const r = d.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close()
  }
  d.showModal()
  return { d, body, foot, close }
}
export function ask(
  title: string,
  input: HTMLInputElement | HTMLSelectElement | null,
  detail = '',
  action = '确定',
) {
  return new Promise<string | null>((resolve) => {
    const { d, body, foot, close } = dialog(title, 'ww-small')
    if (detail) body.append(el('p', '', detail))
    if (input) body.append(input)
    const ok = button(action, undefined, undefined, false, 'primary')
    ok.onclick = () => {
      if (input && !input.value.trim()) {
        input.focus()
        return
      }
      resolve(input?.value.trim() || 'yes')
      close()
    }
    foot.append(button('取消', undefined, close), ok)
    d.addEventListener('close', () => resolve(null))
    if (input) {
      input.focus()
      if (input instanceof HTMLInputElement) input.select()
      input.onkeydown = (e) => {
        if (e.key === 'Enter' && !e.isComposing) ok.click()
      }
    }
  })
}
export function popover(owner: HTMLElement, anchor: HTMLElement | DOMRect, cls = '', align: 'start' | 'end' = 'end') {
  owner.querySelectorAll(':scope > .ww-pop').forEach((n) => n.remove())
  const node = div('ww-pop ' + cls)
  const r = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : anchor
  owner.append(node)
  const place = () => {
    if (!node.isConnected) return
    const h = node.offsetHeight,
      w = node.offsetWidth
    node.style.left = Math.max(6, Math.min(innerWidth - w - 6, align === 'start' ? r.left : r.right - w)) + 'px'
    node.style.top =
      Math.max(
        6,
        Math.min(
          innerHeight - h - 6,
          r.bottom + h + 6 <= innerHeight || r.top < h + 6 ? r.bottom + 5 : r.top - h - 5,
        ),
      ) + 'px'
  }
  const dismiss = (e: Event) => {
    if (node.contains(e.target as Node)) return
    if (anchor instanceof HTMLElement && anchor.contains(e.target as Node)) return
    node.remove()
  }
  const key = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      node.remove()
    }
  }
  const resize = new ResizeObserver(place)
  resize.observe(node)
  const observer = new MutationObserver(() => {
    if (!node.isConnected) {
      resize.disconnect()
      observer.disconnect()
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('keydown', key, true)
      window.removeEventListener('resize', place)
      node.dispatchEvent(new Event('dismiss'))
    }
  })
  observer.observe(document.body, { subtree: true, childList: true })
  document.addEventListener('pointerdown', dismiss, true)
  document.addEventListener('keydown', key, true)
  window.addEventListener('resize', place)
  queueMicrotask(place)
  return node
}
export function menu(root: HTMLElement, anchor: HTMLElement | DOMRect, actions: Record<string, () => unknown>) {
  const pop = popover(root, anchor, 'ww-menu')
  for (const [text, action] of Object.entries(actions)) {
    pop.append(
      button(text, undefined, () => {
        pop.remove()
        return action()
      }),
    )
  }
  return pop
}
export function get<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem('yy.write.' + key) || 'null') ?? fallback
  } catch {
    return fallback
  }
}
export function set(key: string, value: unknown) {
  try {
    localStorage.setItem('yy.write.' + key, JSON.stringify(value))
  } catch {
    /* settings are optional */
  }
}
