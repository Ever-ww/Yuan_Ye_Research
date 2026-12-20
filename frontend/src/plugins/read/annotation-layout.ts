import type { Anchor, PageRect } from './annotation-store'
import { isLeftColumn } from './pdf-columns'
import { enableQuestionResize } from './question-resize'
import './annotation-pins.css'

export type SheetAt = (page: number) => HTMLElement | undefined

export function floatingLayout(
  scroller: HTMLElement, stack: HTMLElement, sheetAt: SheetAt, layer: HTMLElement, signal: AbortSignal,
) {
  let frame = 0
  const sizes = new WeakMap<HTMLElement, ReturnType<typeof enableQuestionResize>>()
  let sizing: ReturnType<typeof enableQuestionResize> | undefined
  let current: { element: HTMLElement; anchor: Anchor; above: boolean } | undefined
  const pins = new Map<HTMLElement, PageRect[]>()
  const clamp = (x: number, low: number, high: number) => Math.max(low, Math.min(x, high))

  function position() {
    frame = 0
    const { clientHeight: height, clientWidth: width } = scroller
    if (!width || !height) return
    const origin = scroller.getBoundingClientRect()
    const sheets = new Map<number, DOMRect>()
    function locate(r: PageRect) {
      const page = sheets.get(r.page) ?? sheetAt(r.page)?.getBoundingClientRect()
      if (!page) return
      sheets.set(r.page, page)
      const left = page.left - origin.left + r.x * page.width
      const top = page.top - origin.top + r.y * page.height
      const right = left + r.w * page.width
      const bottom = top + r.h * page.height
      if (top > height || bottom < 0 || right < 0 || left > width) return
      return { left, top, right, bottom, page, rect: r }
    }

    type Marker = { el: HTMLElement; top: number; margin: number }
    const columns: Record<'left' | 'right', Marker[]> = { left: [], right: [] }
    for (const [el, rects] of pins) {
      let box
      for (const r of rects) {
        box = locate(r)
        if (box) break
      }
      el.hidden = !box
      if (!box) continue
      const { page, rect, top, bottom } = box
      const side = isLeftColumn(sheetAt(rect.page)!, page, rect) ? 'left' : 'right'
      const margin = page[side] - origin.left
      el.dataset.side = side
      el.toggleAttribute('data-compact', (side === 'left' ? box.left : width - box.right) < 56)
      columns[side].push({ el, top: (top + bottom) / 2, margin })
    }
    // The margins are independent. Left and right questions on the same row
    // stay aligned. Dense margins wrap instead of overlapping neighbouring pins.
    for (const side of ['left', 'right'] as const) {
      const visible = columns[side].sort((a, b) => a.top - b.top)
      const capacity = Math.max(1, Math.floor((height - 2) / 34))
      let last = 0, inset = 0, space = 0
      for (const [index, { el, top, margin }] of visible.entries()) {
        if (index % capacity === 0) {
          last = 4 - 34
          inset += space
          space = 0
        }
        const remaining = Math.min(capacity - index % capacity, visible.length - index) - 1
        const h = el.offsetHeight, w = el.offsetWidth
        const limit = height - h - 4 - remaining * 34
        last = clamp(top - h / 2, last + 34, limit)
        const x = side === 'left' ? Math.max(3, margin - w - 4) + inset : Math.min(margin + 4, width - w - 3) - inset
        el.style.top = last + 'px'
        el.style.left = clamp(x, 3, width - w - 3) + 'px'
        space = Math.max(space, w + 4)
      }
    }
    if (!current || current.element.matches(':modal')) return
    const { element, anchor, above } = current
    const boxes = anchor.rects.map(locate).filter(b => b !== undefined)
    element.style.visibility = boxes.length ? '' : 'hidden'
    if (!boxes.length) return
    const start = boxes[0], end = boxes[boxes.length - 1]
    const headroom = start.top - 20
    const below = height - end.bottom - 20
    element.style.maxWidth = Math.max(0, width - 16) + 'px'
    // Keep the tools unconstrained by the previous side so expanding the
    // colour palette triggers ResizeObserver. Tooltips aren't part of the box.
    if (!above) element.style.maxHeight = height - 16 + 'px'
    // Shrinking a bubble below the original threshold must not flip it to
    // the other side of the selection while the pointer is still dragging.
    const desired = above ? Math.max(Math.min(340, height * .55), sizing?.height() ?? 0) : element.offsetHeight
    const onTop = above ? headroom >= desired || headroom >= below : below < desired && headroom > below
    const point = onTop ? start : end
    const mid = (Math.max(point.left, 0) + Math.min(point.right, width)) / 2
    // If a selection fills the entire viewport, keep the controls reachable.
    element.dataset.side = onTop ? 'top' : 'bottom'
    if (above) element.style.maxHeight = Math.min(height - 16, Math.max(205, onTop ? headroom : below)) + 'px'
    const w = element.offsetWidth, h = element.offsetHeight
    const offset = above && sizing ? sizing.offset(w) : w / 2
    const x = clamp(mid - offset, 8, width - w - 8)
    const y = clamp(onTop ? point.top - h - 12 : point.bottom + 12, 8, height - h - 8)
    element.style.left = x + 'px'
    element.style.top = y + 'px'
    element.style.setProperty('--pointer', clamp(mid - x, 16, w - 16) + 'px')
    element.dataset.tip = height - y - h > 52 ? 'bottom' : 'top'
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(position)
  }
  const observer = new ResizeObserver(schedule)
  // Restored annotations can be available before the PDF text layer. Its
  // asynchronous arrival doesn't change the reserved page size.
  const textReady = new MutationObserver(changes => {
    if (pins.size && changes.some(change => [...change.addedNodes].some(node =>
      node instanceof HTMLElement && node.classList.contains('textLayer')))) schedule()
  })
  textReady.observe(stack, { childList: true, subtree: true })
  observer.observe(stack)
  observer.observe(scroller)
  scroller.addEventListener('scroll', schedule, { signal, passive: true })
  signal.addEventListener('abort', () => {
    cancelAnimationFrame(frame)
    observer.disconnect()
    textReady.disconnect()
  }, { once: true })
  function hide() {
    if (current) {
      if (current.above) sizing?.cancel()
      observer.unobserve(current.element)
      current.element.hidden = true
      current = undefined
    }
  }
  return {
    hide,
    show(element: HTMLElement, anchor: Anchor, above: boolean) {
      hide()
      // The note and question cards have separate resize handles and dimensions.
      if (above) {
        sizing = sizes.get(element) ?? enableQuestionResize(element, scroller, schedule, signal)
        sizes.set(element, sizing)
      }
      current = { element, anchor, above }
      element.hidden = false
      observer.observe(element)
      cancelAnimationFrame(frame)
      position()
    },
    clearPins() {
      pins.clear()
      layer.replaceChildren()
    },
    pin(el: HTMLElement, rects: PageRect[]) {
      pins.set(el, rects)
      el.hidden = true
      layer.append(el)
      schedule()
    },
  }
}
