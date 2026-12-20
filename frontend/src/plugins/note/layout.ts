const key = 'yy.note.assistant.layout.v1'
const changes = new EventTarget()
type Layout = { width: number, collapsed?: boolean }

function read(): Layout {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || '{}')
    return {
      width: Number.isFinite(saved?.width) && saved.width > 0 ? saved.width : 0,
      collapsed: typeof saved?.collapsed === 'boolean' ? saved.collapsed : undefined,
    }
  } catch { return { width: 0 } }
}

export let layout = read()

export function changeLayout(next: Partial<Layout>) {
  layout = { ...layout, ...next }
  try { localStorage.setItem(key, JSON.stringify(layout)) } catch { /* Keep this tab usable. */ }
  changes.dispatchEvent(new Event('change'))
}

export function watchLayout(fn: () => void) {
  changes.addEventListener('change', fn)
  return () => changes.removeEventListener('change', fn)
}

window.addEventListener('storage', event => {
  if (event.key !== key && event.key !== null) return
  layout = read()
  changes.dispatchEvent(new Event('change'))
})
