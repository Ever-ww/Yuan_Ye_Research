import { ChevronDown, createElement, type IconNode } from 'lucide'
import './agent-picker.css'

export type Choice = { id: string; label: string }
export type Harness = { id: string; models: (Choice & { efforts: Choice[] })[] }
const names: Record<string, string> = { codex: 'Codex', claude: 'Claude Code', copilot: 'Copilot', gemini: 'Gemini' }
export const harnessName = (id: string) => Object.hasOwn(names, id) ? names[id] : id

// Keep the native select for keyboard, touch and screen reader support.
export function picker(label: string, glyph: IconNode) {
  const input = document.createElement('select')
  input.setAttribute('aria-label', label)
  const text = document.createElement('span')
  const node = document.createElement('div')
  node.className = 'yy-agent-choice'
  const icon = (shape: IconNode, size: number) =>
    createElement(shape, { width: size, height: size, 'stroke-width': 1.7, 'aria-hidden': 'true' })
  node.append(icon(glyph, 14), text, icon(ChevronDown, 12), input)
  function render() {
    text.textContent = input.selectedOptions[0]?.text ?? label
    input.title = label + ' · ' + text.textContent
  }
  function fill(items: Choice[], value = '', placeholder = label) {
    input.replaceChildren(new Option(placeholder, ''), ...items.map(item => new Option(item.label, item.id)))
    input.value = items.some(item => item.id === value) ? value : ''
    render()
  }
  fill([])
  return { input, node, fill, render }
}
