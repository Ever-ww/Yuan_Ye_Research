import { Maximize2, Minimize2, createElement } from 'lucide'
import './question-expand.css'

// A paragraph may wrap very differently in the two views. Keep the same part
// of it at the center, or use scroll progress for an unformatted live reply.
function readingPosition(scroll: HTMLElement) {
  const top = scroll.scrollTop
  const range = scroll.scrollHeight - scroll.clientHeight
  const middle = () => scroll.getBoundingClientRect().top + scroll.clientHeight / 2
  const center = middle()
  const block = Array.from(scroll.querySelectorAll('.rq-answer > *'))
    .find(element => element.getBoundingClientRect().bottom >= center)
  const rect = block?.getBoundingClientRect()
  const offset = rect?.height ? (center - rect.top) / rect.height : 0
  return () => {
    if (top <= 1 || range <= 0) scroll.scrollTop = 0
    else if (range - top < 2) scroll.scrollTop = scroll.scrollHeight
    else if (block?.isConnected) {
      const current = block.getBoundingClientRect()
      scroll.scrollTop += current.top + current.height * offset - middle()
    } else scroll.scrollTop = top / range * (scroll.scrollHeight - scroll.clientHeight)
  }
}

export function questionExpansion(
  box: HTMLDialogElement, toggle: HTMLButtonElement, scroll: HTMLElement, signal: AbortSignal,
) {
  const question = scroll.querySelector('h3')!
  let original: { top: number; width: number; question: Node | null; expandedTop: number } | undefined
  let pressedOutside = false

  function label(expanded: boolean) {
    const text = expanded ? '还原' : '放大'
    toggle.title = text
    toggle.setAttribute('aria-label', text)
    toggle.replaceChildren(createElement(expanded ? Minimize2 : Maximize2, { 'aria-hidden': 'true' }), text)
  }
  label(false)

  function expand() {
    const resume = readingPosition(scroll)
    const top = scroll.scrollTop, width = scroll.clientWidth
    // An open non-modal dialog must close before it can enter the top layer.
    box.close()
    box.showModal()
    label(true)
    scroll.focus({ preventScroll: true })
    resume()
    original = { top, width, question: question.firstChild, expandedTop: scroll.scrollTop }
  }

  function restore() {
    if (!original) return
    const saved = original
    const unchanged = saved.question === question.firstChild && saved.expandedTop === scroll.scrollTop
    const resume = readingPosition(scroll)
    close()
    box.open = true
    if (unchanged && saved.width === scroll.clientWidth) scroll.scrollTop = saved.top
    else resume()
    toggle.focus({ preventScroll: true })
  }

  function close() {
    if (box.open) box.close()
    if (original) label(false)
    original = undefined
    pressedOutside = false
  }

  function outside(event: MouseEvent) {
    if (event.target !== box || !original) return false
    const { left, right, top, bottom } = box.getBoundingClientRect()
    return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom
  }
  toggle.onclick = () => original ? restore() : expand()
  // A text selection can begin inside the answer and end over the backdrop.
  box.onpointerdown = e => { pressedOutside = outside(e) }
  box.onclick = e => {
    if (pressedOutside && outside(e)) restore()
    pressedOutside = false
  }
  box.oncancel = e => { e.preventDefault(); restore() }
  signal.addEventListener('abort', close, { once: true })
  return { restore, close }
}
