import { ensureNote, noteOrigin, noteProblem } from './service'
import { openPlugin } from '../contract'
import { changeLayout } from './layout'
import './style.css'

export function mount(container: HTMLElement) {
  const row = document.createElement('div')
  row.className = 'yy-note-launch'
  row.innerHTML = `
    <button type="button" data-notes aria-label="独立打开 NoteDiscovery">独立笔记库
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
           stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M9 2h5v5m0-5L7 9M6 3H3a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-3"/>
      </svg>
    </button>
    <button type="button" data-chat>打开小记</button>
    <span role="alert" hidden></span>`
  const button = row.querySelector<HTMLButtonElement>('[data-notes]')!
  row.querySelector<HTMLButtonElement>('[data-chat]')!.onclick = () => {
    changeLayout({ collapsed: false })
    openPlugin(row, 'note')
  }
  const error = row.querySelector<HTMLElement>('[role=alert]')!
  const request = new AbortController()
  button.onclick = async () => {
    button.disabled = error.hidden = true
    try {
      await ensureNote(request.signal, 'check')
      if (!request.signal.aborted) window.open(noteOrigin + '/', '_blank', 'noopener,noreferrer')
    } catch (cause) {
      error.textContent = noteProblem(cause)
      error.hidden = false
    } finally {
      button.disabled = false
    }
  }
  container.append(row)
  return () => {
    request.abort()
    row.remove()
  }
}
