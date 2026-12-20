import { ListX, Trash2, createElement } from 'lucide'
import './question-menu.css'

export function questionMenu(
  box: HTMLElement, more: HTMLButtonElement, signal: AbortSignal, remove: (all: boolean) => Promise<void>,
) {
  const pop = document.createElement('div')
  pop.className = 'rq-actions'
  pop.hidden = true
  pop.innerHTML = `
    <div class="rq-manage" role="group" aria-label="删除问答">
      <button type="button">删除本条问答</button>
      <button type="button" aria-label="删除本组选段的全部问答">删除本组全部问答</button>
    </div>
    <div class="rq-confirm" role="alertdialog" aria-label="确认删除问答" hidden>
      <strong></strong><p>保留高亮和 Orca 聊天记录。</p>
      <footer><button type="button">取消</button><button type="button">确认删除</button></footer>
    </div>`
  box.append(pop)
  const [one, all, cancel, confirm] = pop.querySelectorAll('button')
  const options = pop.querySelector<HTMLElement>('.rq-manage')!
  const prompt = pop.querySelector<HTMLElement>('.rq-confirm')!
  const title = prompt.querySelector('strong')!
  one.prepend(createElement(Trash2, { 'aria-hidden': 'true' }))
  all.prepend(createElement(ListX, { 'aria-hidden': 'true' }))
  let count = 0

  function close(restore = false) {
    pop.hidden = true
    more.setAttribute('aria-expanded', 'false')
    if (restore) more.focus({ preventScroll: true })
  }
  function open(last = false) {
    options.hidden = false
    prompt.hidden = true
    pop.hidden = false
    const trigger = more.getBoundingClientRect(), bounds = box.getBoundingClientRect()
    pop.style.top = trigger.bottom - bounds.top + 4 + 'px'
    pop.style.setProperty('--rq-trigger', bounds.right - trigger.right - 1 + 'px')
    more.setAttribute('aria-expanded', 'true')
    const start = last ? all : one
    start.focus({ preventScroll: true })
  }
  function ask(group: boolean) {
    options.hidden = true
    prompt.hidden = false
    title.textContent = group ? '删除该选段的全部 ' + count + ' 条问答？' : '删除本条问答？'
    cancel.focus({ preventScroll: true })
    confirm.onclick = () => {
      if (pop.hidden || prompt.hidden) return
      close(true)
      void remove(group)
    }
  }
  one.onclick = () => ask(false)
  all.onclick = () => ask(true)
  cancel.onclick = () => close(true)
  more.onclick = () => pop.hidden ? open() : close(true)
  more.onkeydown = e => {
    if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return
    e.preventDefault()
    open(e.key === 'ArrowUp')
  }
  pop.onkeydown = e => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close(true)
    } else if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault()
      const controls = options.hidden ? [cancel, confirm] : [one, all]
      controls.find(b => b !== document.activeElement)?.focus()
    }
  }
  function outside(e: Event) {
    if (!pop.hidden && !e.composedPath().includes(pop) && !e.composedPath().includes(more)) close()
  }
  document.addEventListener('pointerdown', outside, { signal, capture: true })
  document.addEventListener('focusin', outside, { signal, capture: true })
  return (answers: number) => {
    count = answers
    close()
  }
}
