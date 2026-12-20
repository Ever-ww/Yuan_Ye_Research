import { Check, ChevronLeft, ChevronRight } from 'lucide'
import { button, div, el, icon, popover } from './ui'

export type MenuItem = { label: string; checked: boolean } & ({ items: MenuItem[] } | { choose: () => void })

const levels = ['Harness', '模型', '思考强度']

export function openWriterMenu(trigger: HTMLButtonElement, entries: MenuItem[]) {
  const pop = popover(trigger.parentElement!, trigger, 'wa-cascade')
  const panels: HTMLElement[] = []
  const path: HTMLButtonElement[] = []
  // Reserve space for both child panels so hovering never moves the parent.
  const edge = trigger.getBoundingClientRect().right
  const left = innerWidth - edge < 390 && edge >= 570
  const stacked = innerWidth - edge < 390 && !left
  pop.classList.toggle('stacked', stacked)
  trigger.setAttribute('aria-expanded', 'true')
  let hover: number | undefined
  const close = () => pop.remove()
  window.addEventListener('resize', close)
  pop.addEventListener('dismiss', () => {
    clearTimeout(hover)
    window.removeEventListener('resize', close)
    trigger.setAttribute('aria-expanded', 'false')
    if (document.activeElement === document.body) trigger.focus({ preventScroll: true })
  })
  pop.addEventListener('focusout', e => {
    if (e.relatedTarget instanceof Node && !pop.contains(e.relatedTarget) && e.relatedTarget !== trigger) close()
  })

  function trim(depth: number) {
    clearTimeout(hover)
    panels.splice(depth + 1).forEach(panel => panel.remove())
    path.splice(depth).forEach(row => row.setAttribute('aria-expanded', 'false'))
    panels[depth].hidden = false
  }

  function back(depth: number) {
    const parent = path[depth - 1]
    trim(depth - 1)
    parent.focus({ preventScroll: true })
  }

  function show(items: MenuItem[], depth: number, focus: boolean) {
    const panel = div('wa-menu')
    panel.setAttribute('role', 'menu')
    panel.setAttribute('aria-label', levels[depth])
    panel.dataset.level = String(depth)
    const header = div('wa-menu-title', levels[depth])
    if (stacked && depth) {
      const previous = button('返回' + levels[depth - 1], ChevronLeft)
      previous.onclick = () => back(depth)
      header.prepend(previous)
    }
    panel.append(header)
    const rows = items.map(item => {
      const row = button(item.label)
      row.removeAttribute('title')
      row.tabIndex = -1
      row.setAttribute('role', 'menuitemradio')
      row.setAttribute('aria-checked', String(item.checked))
      row.replaceChildren(el('span', '', item.label))
      if (item.checked) row.prepend(icon(Check, 15))
      if ('items' in item) {
        row.append(icon(left ? ChevronLeft : ChevronRight, 14))
        row.setAttribute('aria-haspopup', 'menu')
        row.setAttribute('aria-expanded', 'false')
      }
      const open = (activate: boolean) => {
        trim(depth)
        if ('items' in item) {
          path.push(row)
          row.setAttribute('aria-expanded', 'true')
          if (stacked) panel.hidden = true
          show(item.items, depth + 1, activate)
        } else if (activate) {
          close()
          item.choose()
          trigger.focus({ preventScroll: true })
        }
      }
      row.onclick = () => open(true)
      row.onpointerenter = event => {
        if (stacked || event.pointerType !== 'mouse') return
        clearTimeout(hover)
        if (path[depth] === row) return
        // A diagonal move into a tall submenu can cross an adjacent row.
        hover = window.setTimeout(() => open(false), path[depth] ? 180 : 90)
      }
      row.onpointerleave = () => clearTimeout(hover)
      panel.append(row)
      return row
    })
    panels.push(panel)
    pop.append(panel)
    if (depth && !stacked) {
      const origin = pop.getBoundingClientRect()
      const prev = panels[depth - 1].getBoundingClientRect()
      const anchor = path[depth - 1].getBoundingClientRect()
      const bottom = origin.bottom > panel.offsetHeight + 8 ? origin.bottom : innerHeight - 8
      panel.style.left = (left ? prev.left - panel.offsetWidth : prev.right) - origin.left + 'px'
      panel.style.top = Math.max(8, Math.min(anchor.top - header.offsetHeight - 6, bottom - panel.offsetHeight)) - origin.top + 'px'
    }
    const highlight = (row: HTMLButtonElement) => {
      row.focus({ preventScroll: true })
      if (row.offsetTop < panel.scrollTop + header.offsetHeight) panel.scrollTop = row.offsetTop - header.offsetHeight
      else if (row.offsetTop + row.offsetHeight > panel.scrollTop + panel.clientHeight)
        panel.scrollTop = row.offsetTop + row.offsetHeight - panel.clientHeight
    }
    if (focus) highlight(rows[items.findIndex(item => item.checked)] ?? rows[0])
    panel.onkeydown = event => {
      const index = rows.indexOf(document.activeElement as HTMLButtonElement)
      switch (event.key) {
        case 'ArrowUp': case 'ArrowDown': case 'Home': case 'End': {
          trim(depth)
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 :
            (index + (event.key === 'ArrowUp' ? -1 : 1) + rows.length) % rows.length
          highlight(rows[next])
          break
        }
        case 'ArrowRight':
          if (index >= 0 && 'items' in items[index]) rows[index].click()
          break
        case 'ArrowLeft':
          if (depth) back(depth)
          break
        case 'Tab':
          close()
          trigger.focus({ preventScroll: true })
          return
        default: return
      }
      event.preventDefault()
      event.stopPropagation()
    }
  }

  show(entries, 0, true)
}
