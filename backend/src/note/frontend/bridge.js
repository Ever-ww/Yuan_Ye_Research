// Runs on Note's own origin before the editor preloads translations.
(() => {
  try {
    if (!localStorage.getItem('locale')) localStorage.setItem('locale', 'zh-CN')
  } catch { /* Browser storage can be unavailable. */ }

  if (window.parent === window) {
    // The workbench already renders the chat alongside this frame.
    document.addEventListener('DOMContentLoaded', () => {
      const link = document.getElementById('yy-xiaoji-entry')?.content.firstElementChild
      if (!link) return
      const tab = link.cloneNode(true)
      tab.classList.add('mobile-bottom-tab')
      document.querySelector('.mobile-bottom-tabs').prepend(tab)
      link.classList.add('icon-rail-btn')
      document.querySelector('.icon-rail-logo').after(link)
    }, { once: true })
    return
  }
  const hosts = ['http://127.0.0.1:5173', 'http://localhost:5173']

  function busy(app) {
    return app.isSaving || app._saveConflictOpen || app._saveQueued ||
      app._drawingSaveInFlight || app._drawingSaveQueued || app._drawingAutosaveTimeout ||
      app.drawingTextActive || app.drawingIsPointerDown
  }

  async function saved() {
    const app = window.Alpine?.$data(document.body)
    if (!app || typeof app.saveNote !== 'function' || busy(app)) return false
    if (!app.currentNote) return true
    // lastSaved is a transient indicator. Compare against the last acknowledged
    // content hash using NoteDiscovery's own newline normalization.
    const { currentNote, noteContent } = app
    const bytes = new TextEncoder().encode(noteContent.replace(/\r\n?/g, '\n'))
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
    return !busy(app) && app.currentNote === currentNote && app.noteContent === noteContent &&
      app.noteBaseHash === hash
  }

  window.addEventListener('message', async event => {
    if (event.source !== window.parent || !hosts.includes(event.origin)) return
    if (event.data?.type === 'yy:note:write-projects') {
      const app = window.Alpine?.$data(document.body)
      if (typeof app?.loadNotes !== 'function' || !Array.isArray(event.data.projects)) return
      try {
        const result = await fetch('/api/plugins/research_notes/projects', {
          method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(event.data.projects),
        })
        if (!result.ok) throw Error()
        if ((await result.json()).created) await app.loadNotes({ silent: true })
      } catch {
        app.toast?.('未能同步 Write 的思路目录，请检查笔记库或重新进入 Note。', { type: 'warning' })
      }
      return
    }
    const type = event.data?.type
    if (type === 'yy:note:refresh' || type === 'yy:note:open') {
      const app = window.Alpine?.$data(document.body)
      if (typeof app?.loadNotes !== 'function') return
      try {
        if (type === 'yy:note:refresh') {
          await app.loadNotes({ silent: true, refresh: true })
          return
        }
        const path = event.data.path
        if (typeof path !== 'string' || !/\.md$/i.test(path) || /[\\:\x00-\x1f]/.test(path) ||
            path.split('/').some(part => !part || part.startsWith('.'))) return
        const { currentNote, noteContent, noteBaseHash } = app
        const unchanged = () => !busy(app) && app.currentNote === currentNote &&
          app.noteContent === noteContent && app.noteBaseHash === noteBaseHash
        if (!await saved() || !unchanged()) {
          app.toast?.('请先保存当前笔记再打开链接。', { type: 'warning' })
          return
        }
        await app.loadNote(path, true, '', unchanged)
      } catch {
        app.toast?.('未能更新笔记，请检查笔记库。', { type: 'warning' })
      }
      return
    }
    if (!['yy:note:can-stop', 'yy:note:context'].includes(type) || !event.ports[0]) return
    const port = event.ports[0]
    const ok = await saved().catch(() => false)
    const path = ok && type === 'yy:note:context' && window.Alpine?.$data(document.body)?.currentNote
    port.postMessage(path ? { saved: true, path } : { saved: ok })
    port.close()
  })
})()
