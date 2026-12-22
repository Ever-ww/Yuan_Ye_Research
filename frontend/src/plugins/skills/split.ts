import { box, el, readPref, savePref } from './ui'

export function split(container: HTMLElement, onSearch: (query: string, repos?: string[], session?: string) => void) {
  const pane = box('sk-board')
  pane.dataset.guide = 'skills-board'
  const aside = el('aside','sk-agent')
  aside.setAttribute('aria-label','小技')
  const handle = box('sk-divider')
  handle.tabIndex = 0
  handle.setAttribute('role','separator')
  handle.setAttribute('aria-label','调整小技宽度')
  handle.setAttribute('aria-orientation','vertical')
  handle.title = '拖动调整宽度，双击恢复'
  const layout = box('sk-layout',aside,handle,pane)
  container.append(layout)
  let width = Number(readPref('width',0)) || 0, visible = false, pending = false
  let dispose: (()=>void) | undefined
  function size() {
    const available = layout.clientWidth, narrow = available < 730
    if (!available) return
    const max = Math.min(900,available - 390)
    const w = Math.min(max, Math.max(306,width || available * .355))
    handle.hidden = !visible || narrow
    aside.hidden = !visible
    pane.hidden = narrow && visible
    aside.style.width = narrow ? '100%' : Math.round(w)+'px'
    for (const [key,value] of Object.entries({min:306,max,now:w})) handle.setAttribute('aria-value'+key,String(Math.round(value)))
    layout.classList.toggle('sk-open',visible)
  }
  function resize(value:number) {
    width = value ? Math.max(306,Math.min(value,layout.clientWidth - 390,900)) : 0
    size()
  }
  handle.onpointerdown = event => { if (!event.button) handle.setPointerCapture(event.pointerId) }
  handle.onpointermove = event => {
    if (handle.hasPointerCapture(event.pointerId)) resize(event.clientX - layout.getBoundingClientRect().left)
  }
  handle.onlostpointercapture = () => savePref('width',width)
  handle.ondblclick = () => { resize(0); savePref('width',0) }
  handle.onkeydown = event => {
    if (!['ArrowLeft','ArrowRight','Home'].includes(event.key)) return
    event.preventDefault()
    resize(event.key === 'Home' ? 0 : aside.clientWidth + (event.key === 'ArrowRight' ? 20 : -20))
    savePref('width',width)
  }
  const observer = new ResizeObserver(size)
  observer.observe(layout)
  async function show(value:boolean) {
    visible = value
    size()
    if (!visible || dispose || pending) return
    pending = true
    aside.textContent = '正在打开小技…'
    try {
      const [{mountChat}, {api}] = await Promise.all([import('./chat'),import('./api')])
      await api('settings')
      if (layout.isConnected) {
        aside.replaceChildren()
        dispose = mountChat(aside,onSearch)
      }
    } catch {
      const close = el('button', 'sk-btn', '返回广场')
      close.dataset.guide = 'skills-collapse'
      close.onclick = () => void show(false)
      aside.replaceChildren(box('sk-empty','小技暂不可用，请检查服务。',close))
    } finally { pending = false }
  }
  layout.addEventListener('yy-skills-collapse', () => { void show(false); pane.querySelector<HTMLButtonElement>('.sk-toggle')?.focus() })
  size()
  return {pane, show, toggle: () => show(!visible), cleanup: () => { observer.disconnect(); dispose?.(); layout.remove() }}
}
