import { FolderTree } from 'lucide'
import { api, type Detail, type Skill } from './api'
import { filesOf } from './importer'
import { box, btn, el, errorLabel } from './ui'

const changed = '目录版本已更新，请返回广场重新打开技能包。'

// A standalone SKILL tab and an expanded collection member share this reader.
// Keep the instruction text usable while an optional file list is in flight.
export async function previewSkill(host:HTMLElement, item:Pick<Skill,'id'|'commit'>, signal:AbortSignal,
                                   ready?:Detail, onCount?:(count:number)=>void) {
  const endpoint = 'catalog/'+encodeURIComponent(item.id)
  const pending = el('span','sk-muted','正在读取 SKILL.md…')
  host.replaceChildren(pending)
  try {
    const part = ready ?? await api<Detail>(endpoint+'?preview=skill',undefined,signal)
    if (signal.aborted || pending.parentElement!==host) return
    if (item.commit && part.commit!==item.commit) throw Error(changed)
    const commit = part.commit
    const view = box('sk-files')
    host.replaceChildren(view)
    if (part.packageError) host.prepend(el('p','sk-warning',part.packageError))
    function show(files:string[]) {
      view.replaceChildren(filesOf({files,text:part.text},file=>{
        const query = new URLSearchParams({path:file})
        if (commit) query.set('commit',commit)
        return api(endpoint+'/file?'+query,undefined,signal)
      }))
      onCount?.(files.length)
    }
    if (!part.filesDeferred) return show(part.files)
    const text = el('pre','sk-raw',part.text)
    text.tabIndex = 0
    const actions = box('sk-row',btn('查看配套文件',list,FolderTree,'plain blue'))
    actions.setAttribute('role','status')
    view.append(actions,text)
    async function list() {
      actions.replaceChildren(el('span','sk-muted','正在读取配套文件清单…'))
      try {
        if (!commit) throw Error(changed)
        const result = await api<{files:string[];commit:string}>(
          endpoint+'/files?commit='+encodeURIComponent(commit),undefined,signal)
        if (signal.aborted || view.parentElement!==host) return
        if (result.commit!==commit) throw Error(changed)
        if (result.files.some(file=>file!=='SKILL.md')) show(result.files)
        else {
          actions.replaceChildren(el('span','sk-muted','此技能没有配套文件。'))
          onCount?.(1)
        }
      } catch (e) {
        if (!signal.aborted) actions.replaceChildren(errorLabel(e),btn('重试',list))
      }
    }
  } catch (e) {
    if (signal.aborted || pending.parentElement!==host) return
    host.replaceChildren(box('sk-row',errorLabel(e),btn('重试',()=>previewSkill(host,item,signal,undefined,onCount))))
  }
}
