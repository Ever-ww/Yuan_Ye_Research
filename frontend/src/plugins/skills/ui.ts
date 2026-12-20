import { createElement, type IconNode, X } from 'lucide'
import { openPluginSettings } from '../contract'
import { GitHubLimit } from './api'

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
  const node = document.createElement(tag)
  node.className = cls
  if (text) node.textContent = text
  return node
}
export function box(cls: string, ...children: (Node | string)[]) {
  const node = el('div', cls)
  node.append(...children)
  return node
}
export const icon = (shape: IconNode, size = 16) => createElement(shape, {width:size,height:size,'stroke-width':1.7,'aria-hidden':'true'})
export const message = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试。'
export function tokenHint() {
  const prompt = el('span','sk-token-hint','可填写 GitHub Token 提高请求额度。')
  prompt.append(btn('设置 GitHub Token',()=>openPluginSettings(prompt,'skills','token'),undefined,'plain blue'))
  return prompt
}
export function errorLabel(error:unknown) {
  const label = el('span','sk-grow',message(error))
  if (error instanceof GitHubLimit && error.tokenRequired) label.append(tokenHint())
  return label
}
export function notify(host: HTMLElement, msg: string) {
  const root = host.closest('dialog, .sk-board, .sk-settings') ?? host
  root.querySelector('.sk-toast')?.remove()
  const toast = el('div','sk-toast',msg)
  toast.setAttribute('role','status')
  root.append(toast)
  setTimeout(() => toast.remove(), 5000)
}
export function btn(text: string, action: () => unknown, shape?: IconNode, cls = '', compact = false) {
  const button = el('button','sk-btn ' + cls)
  button.type = 'button'
  if (shape) button.append(icon(shape))
  if (compact) { button.title = text; button.setAttribute('aria-label',text) }
  else button.append(text)
  button.onclick = () => { void Promise.resolve().then(action).catch(e => {
    if (button.isConnected && e?.name !== 'AbortError') notify(button, message(e))
  }) }
  return button
}
export function input(label:string, value = '', type = 'text') {
  const field = el('input','sk-field')
  field.type = type
  field.value = value
  field.setAttribute('aria-label',label)
  field.placeholder = label
  return field
}
export function choice(label: string, options: Record<string,string>, value = '') {
  const node = el('select', 'sk-field')
  node.setAttribute('aria-label', label)
  for (const [id, text] of Object.entries(options)) node.add(new Option(text, id))
  if (value) node.value = value
  return node
}
export function link(text:string, href:string) {
  const a = el('a','sk-link',text)
  if (href.startsWith('https://')) { a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer' }
  return a
}
export function modal(root: HTMLElement, title: string) {
  const d = el('dialog', 'sk-dialog')
  d.setAttribute('aria-label', title)
  const controller = new AbortController()
  const close = () => d.close()
  const head = box('sk-row sk-dialog-head',el('h2','sk-grow',title),btn('关闭',close,X,'plain',true))
  const body = box('sk-dialog-body')
  const foot = box('sk-row sk-dialog-foot')
  const error = el('div','sk-error')
  error.setAttribute('role','alert')
  d.append(head,body,error,foot)
  root.append(d)
  d.onclose = () => { controller.abort(); d.remove() }
  d.showModal()
  return { d, body, foot, error, close, signal:controller.signal }
}
export function readPref<T>(key:string, fallback:T): T {
  try { return JSON.parse(localStorage.getItem('yy.skills.' + key) || 'null') ?? fallback } catch { return fallback }
}
export function savePref(key: string, value:unknown) {
  try { localStorage.setItem('yy.skills.' + key, JSON.stringify(value)) } catch { /* Session-only. */ }
}
