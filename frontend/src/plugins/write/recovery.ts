import { changes, type Diff } from './files'
import { api, button, dialog, el, notify, pathOf, type Project } from './ui'

type Preview = { revision: string; token: string; changes: Diff[] }

export function recoveryDialog(sheet: HTMLElement, reload: () => Promise<Project[]>) {
  const busy = new Set<string>()
  return (p: Project) => {
    if (busy.has(p.id)) return notify('正在检查「' + p.name + '」的恢复记录，请稍候。')
    const url = pathOf(p.id) + '/recovery/'
    const { d, body, foot, close } = dialog('项目待恢复', 'ww-small')
    const name = el('p', '', '「' + p.name + '」')
    const status = el('p', 'ww-conflict')
    status.setAttribute('role', 'status')
    const later = button('稍后处理', undefined, close)
    const retry = button('重试恢复', undefined, () => perform('retry'))
    const compare = button('查看差异', undefined, () => perform('preview'), false, 'primary')

    function explain(message: string) {
      d.classList.remove('ww-task-diff')
      status.textContent = message
      body.replaceChildren(name, status,
        el('p', '', '请先备份项目和恢复目录，关闭占用文件的程序。重试时会核对文件，遇到冲突会暂停。'),
        el('p', 'muted', '项目 ID　' + p.id))
      retry.className = p.recoveryCanCompare ? 'outline' : 'primary'
      foot.replaceChildren(later, retry)
      if (p.recoveryCanCompare) foot.append(compare)
    }

    async function perform(action: 'preview' | 'keep' | 'retry', preview?: Preview) {
      if (busy.has(p.id)) return
      busy.add(p.id)
      status.textContent = '正在检查恢复记录…'
      for (const b of foot.querySelectorAll('button')) b.disabled = b !== later
      try {
        if (action === 'preview') {
          const result = await api<Preview>(url + action)
          if (!d.open) return
          if (result.revision !== p.revision) throw Error('项目已更新，请重新打开项目库。')
          d.classList.add('ww-task-diff')
          status.textContent = '减号表示保存前的内容，加号表示当前磁盘内容。保留当前文件后，仍可从版本历史恢复原稿。'
          body.replaceChildren(name, status, changes(result.changes))
          foot.replaceChildren(later, button('保留当前文件', undefined, () => perform('keep', result), false, 'primary'))
          later.focus()
          return
        }
        await api(url + action, { revision: p.revision, token: preview?.token })
      } catch (error) {
        const message = error instanceof Error ? error.message : '暂时无法恢复，请稍后重试。'
        // A retry may identify a text conflict. On a cleanup error, the new
        // revision may already be committed. Never reuse the old preview.
        if (action !== 'preview' && sheet.isConnected) {
          const items = await reload().catch(() => null)
          const latest = items?.find(item => item.id === p.id)
          if (items && !latest?.recoveryPending) close()
          if (latest) p = latest
        }
        if (d.open) {
          explain(message)
          later.focus()
        } else if (sheet.isConnected) notify(message)
        return
      } finally {
        busy.delete(p.id)
        retry.disabled = compare.disabled = false
      }
      close()
      if (!sheet.isConnected) return
      await reload()
      notify(action === 'keep' ? '已保留当前文件，原稿可在版本历史中查看。'
        : '「' + p.name + '」已完成恢复。' + (p.deleted ? '项目仍在回收站中。' : ''))
    }
    explain(p.recoveryDetail || '上次保存中断，暂时无法打开此项目。')
  }
}
