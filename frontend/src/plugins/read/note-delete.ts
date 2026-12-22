export class NoteChanged extends Error {}

type Removal = {
  page: number
  text: string
  draft: boolean
  sample: boolean
  signal: AbortSignal
  remove: () => Promise<void>
}

export function confirmNoteDelete({ page, text, draft, sample, signal, remove }: Removal) {
  const dialog = document.createElement('dialog')
  dialog.className = 'rn-delete-dialog'
  const title = draft ? '删除草稿' : '删除笔记'
  dialog.setAttribute('aria-label', title)
  dialog.innerHTML = `
    <h2></h2><section><small></small><p></p></section>
    <p></p><div role="alert"></div>
    <footer><button autofocus>取消</button><button hidden>重新读取</button><button>确认删除</button></footer>`
  dialog.querySelector('h2')!.textContent = title
  dialog.querySelector('small')!.textContent = '第 ' + page + ' 页'
  const [preview, description] = dialog.querySelectorAll('p')
  preview.textContent = text
  description.textContent = draft ? '这条草稿尚未保存，删除后无法恢复。'
    : sample ? '只删除当前示例中的笔记，不会修改 Note。'
    : '将同步删除 Note 中的这条笔记和对应摘录。其他笔记和 PDF 原文会保留。'
  const error = dialog.querySelector('div')!
  const [cancel, reload, confirm] = dialog.querySelectorAll('button')
  return new Promise<'deleted' | 'reload' | 'cancel'>(resolve => {
    const close = () => dialog.close()
    signal.addEventListener('abort', close, { once: true })
    dialog.onclose = () => {
      signal.removeEventListener('abort', close)
      dialog.remove()
      const result = dialog.returnValue
      resolve(result === 'deleted' || result === 'reload' ? result : 'cancel')
    }
    dialog.oncancel = event => { if (cancel.disabled) event.preventDefault() }
    cancel.onclick = close
    reload.onclick = () => dialog.close('reload')
    confirm.onclick = async () => {
      cancel.disabled = confirm.disabled = true
      confirm.textContent = '正在删除…'
      error.textContent = ''
      try {
        await remove()
        dialog.close('deleted')
      } catch (e) {
        error.textContent = (e as Error).message
        cancel.disabled = false
        confirm.textContent = '确认删除'
        confirm.disabled = e instanceof NoteChanged
        reload.hidden = !confirm.disabled
        if (!reload.hidden) reload.focus()
      }
    }
    document.body.append(dialog)
    dialog.showModal()
  })
}
