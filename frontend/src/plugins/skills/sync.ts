import { CloudDownload, GitBranch, Square, X } from 'lucide'
import { openPluginSettings } from '../contract'
import { api, localTime, type Progress, type Settings } from './api'
import { box, btn, el, errorLabel, tokenHint } from './ui'

export function syncControls(signal:AbortSignal, changed:()=>void) {
  const summary = el('span','sk-muted')
  const result = box('sk-row sk-sync-result')
  result.setAttribute('role','status')
  const info = box('sk-notice')
  info.setAttribute('role','status')
  const dismiss = btn('关闭提示',()=>{
    info.replaceChildren()
    result.replaceChildren()
  },X,'plain',true)
  const button = btn('同步公共索引',()=>config?.catalogRepo ? start({shared:true}) :
    openPluginSettings(button,'skills','catalog'),CloudDownload,'plain',true)
  const supplement = btn('补充采集',()=>start({}),GitBranch,'plain')
  supplement.title = '使用本机 GitHub 额度，按主题和关键词补充公开技能'
  let timer = 0, pending = false
  let config:Settings|undefined, state:Progress|undefined
  let previous:object|undefined
  const status = box('sk-row sk-sync',summary,button)
  function summaryText() {
    button.disabled = supplement.disabled = pending || !!state?.running || !config
    button.classList.toggle('spinning',!!state?.running)
    button.title = config?.catalogRepo ? '同步公共索引' : '设置公共索引'
    button.setAttribute('aria-label',button.title)
    summary.textContent = state?.running ? state.shared ? '正在更新公共索引' : '正在检索 GitHub' :
      config?.catalogCount ? '公共索引 · '+config.catalogCount.toLocaleString()+' 项技能' :
      config?.catalogRepo ? '公共索引 · 尚未同步' : '未设置公共索引'
    summary.title = [config?.catalogRepo,localTime(config?.catalogUpdatedAt)].filter(Boolean).join(' · ')
  }
  function configure(value:Settings) {
    config = value
    summaryText()
  }
  function schedule() {
    if (!signal.aborted) timer = window.setTimeout(()=>poll(),state?.running ? 1500 : 30000)
  }
  function render(p:Progress, manual:boolean) {
    if (!p.running && (manual || state?.running || (state && state.lastSync !== p.lastSync))) changed()
    state = p
    result.replaceChildren()
    info.replaceChildren()
    if (p.running) {
      info.append(el('span','sk-grow',(p.message || '正在获取仓库') + ' · ' + p.done + '/' + (p.total||'…') + ' · 已发现 '+p.found+' 项'),
        btn('停止同步',()=>poll('sync/cancel',{}),Square,'plain'))
    } else if (p.errors?.length || p.nextRetry || p.tokenRequired) {
      const label = [p.message || '同步结束',p.errors?.length ? p.errors.length+' 条提示':'',
        p.nextRetry ? '可重试时间 '+localTime(p.nextRetry):''].filter(Boolean).join(' · ')
      if (p.errors?.length) {
        const more = el('details','sk-grow')
        more.append(el('summary','',label))
        for (const error of p.errors) more.append(el('p','',error))
        info.append(more)
      } else info.append(el('span','sk-grow',label))
      if (p.tokenRequired) info.append(tokenHint())
      if (p.errors?.length) info.append(btn('重试',()=>start(p.shared ? {shared:true} : previous || {}),undefined,'plain'))
      info.append(dismiss)
    } else if (p.message) result.append(el('span','',p.message),dismiss)
  }
  async function poll(route='sync',body?:object) {
    if (pending || signal.aborted) return
    clearTimeout(timer)
    pending = true
    summaryText()
    try {
      const p = await api<Progress>(route,body,signal)
      if (!signal.aborted && (body || JSON.stringify(state)!==JSON.stringify(p))) render(p,!!body)
    } catch (error) {
      if (!signal.aborted) {
        result.replaceChildren()
        info.replaceChildren(errorLabel(error),btn('重试',()=>poll(route,body)),dismiss)
      }
    } finally { pending = false; summaryText(); schedule() }
  }
  async function start(data:object) {
    if (pending || state?.running) throw Error('正在同步，请等本次任务结束。')
    previous = data
    await poll('sync',data)
  }
  signal.addEventListener('abort',()=>clearTimeout(timer),{once:true})
  return {info,result,status,poll,start,supplement,configure}
}
