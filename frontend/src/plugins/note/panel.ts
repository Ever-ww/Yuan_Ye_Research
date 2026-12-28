import type { PluginLifecycle } from '../contract'
import { activeProjects, ensureNote, noteOrigin, noteProblem } from './service'
import { createChat } from './chat'
import { splitNote } from './split'
import './style.css'

// A one-off port keeps the response tied to this frame and this particular request.
function checkSaved(editor: Window, type = 'yy:note:can-stop') {
  return new Promise<string | undefined>((resolve, reject) => {
    const { port1, port2 } = new MessageChannel()
    const timeout = window.setTimeout(() => {
      port1.close()
      reject(Error('未能确认 Note 的保存状态，请检查笔记后重试。'))
    }, 3000)
    port1.onmessage = event => {
      window.clearTimeout(timeout)
      port1.close()
      if (event.data?.saved === true) resolve(event.data.path || undefined)
      else reject(Error('Note 还有未保存的内容，请等自动保存完成或按 Ctrl+S 保存后重试。'))
    }
    editor.postMessage({ type }, noteOrigin, [port2])
  })
}

export function mount(container: HTMLElement, lifecycle?: PluginLifecycle) {
  const layout = splitNote(container)
  const status = document.createElement('div')
  status.className = 'plugin-error'
  const message = document.createElement('p')
  message.setAttribute('role', 'status')
  const retry = document.createElement('button')
  retry.type = 'button'
  retry.className = 'retry-button'
  retry.textContent = '重新连接 Note'
  status.append(message, retry)
  layout.pane.append(status)
  let frame: HTMLIFrameElement | undefined
  let request: AbortController | undefined
  let sync: AbortController | undefined
  let canDispose = false
  const chat = createChat(layout.chat, layout.close, {
    async context() {
      if (!frame?.contentWindow || frame.hidden) throw Error('请先连接右侧的笔记库。')
      return checkSaved(frame.contentWindow, 'yy:note:context')
    },
    refresh: () => frame?.contentWindow?.postMessage({ type: 'yy:note:refresh' }, noteOrigin),
    open(path) {
      layout.revealNotebook()
      frame?.contentWindow?.postMessage({ type: 'yy:note:open', path }, noteOrigin)
    },
    activity: layout.activity,
  })

  async function syncIdeas() {
    sync?.abort()
    if (container.hidden || !frame?.contentWindow || frame.hidden || !status.hidden) return
    const target = frame.contentWindow
    sync = new AbortController()
    const signal = AbortSignal.any([sync.signal, AbortSignal.timeout(5000)])
    try {
      const projects = await activeProjects(signal)
      if (!projects.length) return
      await ensureNote(signal, 'check')
      if (!signal.aborted && !container.hidden && target === frame.contentWindow) {
        target.postMessage({ type: 'yy:note:write-projects', projects }, noteOrigin)
      }
    } catch {
      // Write may be absent or stopping. Note continues to work independently.
    }
  }

  function resumeEditor() {
    chat.resume()
    frame?.contentWindow?.postMessage({ type: 'yy:note:refresh', indexOnly: true }, noteOrigin)
  }

  const visibility = new MutationObserver(() => {
    void syncIdeas()
    if (!container.hidden && frame && !frame.hidden) resumeEditor()
  })
  visibility.observe(container, { attributes: true, attributeFilter: ['hidden'] })

  async function connect(mode: 'visit' | 'retry' | 'check') {
    sync?.abort()
    request?.abort()
    const current = request = new AbortController()
    message.textContent = '正在打开 NoteDiscovery…'
    retry.hidden = true
    try {
      await ensureNote(current.signal, mode)
      if (current.signal.aborted) return
      // Reuse the native editor, its open note and its undo history across service restarts.
      const existing = frame
      if (!frame) {
        frame = document.createElement('iframe')
        frame.className = 'yy-note-frame'
        frame.title = 'NoteDiscovery 笔记'
        frame.referrerPolicy = 'no-referrer'
        frame.allow = `clipboard-write ${noteOrigin}; fullscreen ${noteOrigin}`
        frame.onload = () => void syncIdeas()
        frame.src = noteOrigin + '/'
        layout.pane.append(frame)
      }
      status.hidden = true
      frame.hidden = false
      if (existing) {
        resumeEditor()
        void syncIdeas()
      } else chat.resume()
    } catch (error) {
      if (current.signal.aborted) return
      if (frame) frame.hidden = true
      message.textContent = noteProblem(error)
      status.hidden = retry.hidden = false
    }
  }

  if (lifecycle) {
    lifecycle.prepare = async action => {
      if (chat.busy()) throw Error('请先等待小记完成当前任务，或点击停止。')
      if (action === 'disable' && chat.hasDraft()) throw Error('小记还有未发送的内容，请先发送或清空草稿。')
      if (frame?.contentWindow) await checkSaved(frame.contentWindow)
      canDispose = action === 'disable'
    }
    // A different tab may disable Note without checking this editor's pending changes.
    lifecycle.canUnload = () => !chat.busy() && !chat.hasDraft() && (!frame || canDispose)
    lifecycle.resumed = () => {
      canDispose = false
      void connect('check')
    }
  }
  retry.onclick = () => void connect('retry')
  void connect('visit')
  return () => {
    visibility.disconnect()
    sync?.abort()
    request?.abort()
    chat.dispose()
    layout.dispose()
    if (frame) frame.onload = null
    frame?.remove()
    status.remove()
  }
}
