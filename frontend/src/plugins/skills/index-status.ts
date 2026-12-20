import { RefreshCw } from 'lucide'
import { api, GitHubLimit, localTime, type Progress, type Settings } from './api'
import { box, btn, el, message } from './ui'

const labels = {ok:'正常', partial:'部分完成', stale:'更新延迟', error:'同步失败', unknown:'状态未知'}
const format = (count?:number|null) => count == null ? '—' : count.toLocaleString('zh-CN')
function time(value?:string|null) {
  if (!value || !Number.isFinite(Date.parse(value))) return '—'
  return new Date(value).toLocaleString('zh-CN', {
    month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false,
  })
}

/** Refresh only the public snapshot. The source, Token and discovery forms may have unsaved edits. */
export function indexStatus(initial:Settings, signal:AbortSignal) {
  const badge = el('span','sk-index-health')
  const metrics = el('dl','sk-index-metrics')
  const note = el('span','sk-conf-note')
  const result = el('span','sk-conf-report')
  result.setAttribute('role','status')
  const sync = btn('立即同步',()=>check(true),RefreshCw)
  const view = box('sk-index-status',metrics,box('sk-conf-between',note,sync),result)
  let config = initial
  let timer = 0, revision = 0, busy = false
  function metric(label:string, value:string, title='') {
    const row = box('',el('dt','',label),el('dd','',value))
    if (title) row.title = title
    return row
  }
  function render() {
    const state = config.catalogStatus || 'unknown'
    badge.dataset.state = busy ? 'busy' : state
    badge.textContent = busy ? '正在同步' : state==='unknown' && !config.catalogCount
      ? config.catalogRepo ? '尚未同步' : '未配置' : labels[state]
    badge.title = config.catalogCheckedAt ? '最近采集完成于 '+localTime(config.catalogCheckedAt) : ''
    sync.disabled = busy || !config.catalogRepo
    sync.title = config.catalogRepo ? '同步已保存的索引 '+config.catalogRepo : '请先保存公共索引仓库'
    const {catalogCount:total, catalogDescribed:described} = config
    const coverage = described!=null && total>0 ? (described/total*100).toFixed(2)+'%' : '—'
    metrics.replaceChildren(
      metric('已收录技能包',format(config.catalogPackages)),
      metric('已收录技能',format(total)),
      metric('等待检查仓库',format(config.catalogPending)),
      metric('技能简介覆盖率',coverage,described==null ? '' : format(described)+' / '+format(total)),
      metric('最近更新时间',time(config.catalogUpdatedAt),localTime(config.catalogUpdatedAt)),
      metric('下次计划采集',time(config.catalogNextRunAt),'云端预计时间，实际运行可能延迟'),
    )
    note.textContent = !config.catalogRepo ? '请先设置公共索引仓库' :
      !config.catalogAuto ? '本机自动检查已关闭' : '下次本机检查  '+time(config.catalogNextCheck)
  }
  function report(text:string, error=false) {
    result.textContent = text
    result.classList.toggle('error',error)
  }
  function update(value:Settings) {
    config = value
    report('')
    render()
    schedule()
  }
  // Observe the service's own schedule. Only the button starts a remote sync.
  function schedule() {
    clearTimeout(timer)
    if (signal.aborted) return
    if (busy) timer = window.setTimeout(()=>check(),1200)
    else if (config.catalogRepo && config.catalogAuto && config.catalogNextCheck) {
      const wait = Date.parse(config.catalogNextCheck)-Date.now()
      if (Number.isFinite(wait)) timer = window.setTimeout(()=>check(false,true),Math.min(3600000,Math.max(15000,wait+2000)))
    }
  }
  async function check(start=false, scheduled=false) {
    clearTimeout(timer)
    const current = ++revision
    const active = () => current===revision && !signal.aborted
    if (start) {
      busy = true
      report('正在检查公共索引…')
      render()
    }
    try {
      const status = await api<Progress>('sync',start ? {shared:true} : undefined,signal)
      if (!active()) return
      const wasBusy = busy
      busy = status.running
      if (busy) {
        if (status.shared) report(status.message || '正在同步公共索引…')
        else report('本机正在补充采集，完成后可同步公共索引。')
      } else if (wasBusy || scheduled) {
        const next = await api<Settings>('settings',undefined,signal)
        if (!active()) return
        config = next
        const warning = status.errors?.[0]
        const tokenHint = status.tokenRequired ? '可在下方「GitHub 连接」配置 Token。' : ''
        report(status.shared ? [warning || status.message,tokenHint].filter(Boolean).join(' ') : '',!!warning)
        window.dispatchEvent(new CustomEvent('yy-skills-settings',{detail:{sync:true}}))
      }
    } catch (error) {
      if (!active()) return
      busy = false
      const hint = error instanceof GitHubLimit && error.tokenRequired ? ' 可在下方「GitHub 连接」配置 Token。' : ''
      report(message(error)+hint,true)
    } finally {
      if (active()) {
        render()
        schedule()
      }
    }
  }
  signal.addEventListener('abort',()=>clearTimeout(timer),{once:true})
  render()
  if (config.catalogRepo) void check()
  return {badge,view,update}
}
