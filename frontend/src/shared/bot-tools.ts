import { createElement, type IconNode } from 'lucide'

export function icon(shape: IconNode, size = 17) {
  const svg = createElement(shape)
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('stroke-width', '1.75')
  svg.setAttribute('aria-hidden', 'true')
  return svg
}

export function tool(label: string, shape: IconNode, text = false) {
  const control = document.createElement('button')
  control.type = 'button'
  control.title = label
  control.setAttribute('aria-label', label)
  control.append(icon(shape))
  if (text) control.append(label)
  return control
}
