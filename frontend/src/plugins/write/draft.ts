import { ask, button, dialog, div, el, label, notify } from './ui'

type Draft = { path: string; text: string; revision: string; key: string }
// Keep a copy across plugin unload even when the browser disallows sessionStorage.
const memory = new Map<string, Draft>()

export function draftBackup(projectId: string) {
  const name = 'yy.write.recovery.' + projectId
  function read(): Draft | undefined {
    try {
      return memory.get(name) ?? JSON.parse(sessionStorage.getItem(name) ?? 'null')
    } catch {
      return memory.get(name)
    }
  }
  function keep(path: string, text: string, revision: string) {
    const draft = { path, text, revision, key: crypto.randomUUID() }
    memory.set(name, draft)
    try {
      sessionStorage.setItem(name, JSON.stringify(draft))
    } catch {
      notify('浏览器无法暂存草稿，请留在当前页面并另存源码。')
    }
    return draft.key
  }
  function clear(key: string) {
    if (read()?.key !== key) return
    memory.delete(name)
    try {
      sessionStorage.removeItem(name)
    } catch {
      /* Storage is disabled. */
    }
  }
  function recover(path: string, text: string, revision: string, restore: (text: string) => void) {
    const draft = read()
    if (!draft) return
    if (draft.path === path && draft.text === text) return clear(draft.key)
    const same = draft.path === path && draft.revision === revision
    const { body, foot, close } = dialog('有未保存的源码草稿')
    const area = el('textarea')
    area.readOnly = true
    area.value = draft.text
    area.rows = 10
    area.style.width = '100%'
    body.append(
      el(
        'p',
        '',
        draft.path +
          (same ? ' · 确认后将恢复到编辑器并自动保存。' : ' · 项目已变化，请复制或下载草稿后手动合并。'),
      ),
      area,
    )
    foot.append(
      downloadDraft(draft.path, draft.text),
      button('放弃草稿', undefined, () => {
        clear(draft.key)
        close()
      }),
    )
    if (same)
      foot.append(
        button(
          '恢复草稿',
          undefined,
          () => {
            restore(draft.text)
            close()
          },
          true,
          'primary',
        ),
      )
  }
  return { keep, clear, recover, read }
}

function downloadDraft(path: string, text: string) {
  return button('下载草稿', undefined, () => {
    const link = el('a')
    link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
    link.download = path.split('/').at(-1)! + '.txt'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 2000)
  })
}

export function compareDraft(path: string, draft: string, disk: string | undefined,
  resolve: (text?: string) => Promise<void>) {
  const {body, foot, close} = dialog('对比与合并', 'ww-merge')
  const current = el('textarea')
  const merged = el('textarea')
  current.readOnly = true
  current.value = disk ?? ''
  merged.value = draft
  current.spellcheck = merged.spellcheck = false
  body.append(el('p', '', path), div('ww-compare',
    label(disk === undefined ? '磁盘文件已删除' : '磁盘内容（只读）', current),
    label('我的草稿（可编辑）', merged)))
  foot.append(downloadDraft(path, draft), div('ww-grow'),
    button('采用磁盘内容', undefined, async () => {
      if (!await ask('采用磁盘内容', null, '确定放弃本地草稿？', '放弃草稿')) return
      await resolve()
      close()
    }),
    button(disk === undefined ? '恢复我的文件' : '保存合并结果', undefined, async () => {
      if (disk !== undefined && !await ask('保存合并结果', null, '将用编辑后的合并文本替换磁盘上的文件内容。', '确认保存')) return
      await resolve(merged.value)
      close()
    }, false, 'primary'))
}
