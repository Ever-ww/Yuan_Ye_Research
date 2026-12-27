import { api, type Item } from './api'
import { enrichmentDialog, noteTask } from './enrichment-dialog'
import type { createRatingPanel } from './rating-panel'

const noteStatus = {
  waiting: '等待小记整理论文和引用',
  running: '小记正在分析论文、提取引用',
  blocked: '小记需要协助，请到 Note → 小记自动化核对任务',
  done: '小记已整理',
}

export function paperCompletion(root: HTMLElement, signal: AbortSignal,
  get: (id: string) => Item | undefined, ratings: ReturnType<typeof createRatingPanel>,
  publish: (item: Item) => void) {
  const inspecting = new Map<string, Promise<Item>>()
  const failures = new Map<string, string>()
  const tried = new Set<string>()
  let timer = 0
  signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true })

  // Share a pending scan between the delayed selection handler and a manual batch.
  function inspect(id: string) {
    const active = inspecting.get(id)
    if (active) return active
    tried.add(id)
    failures.delete(id)
    const work = api.complete(id, signal).then(result => {
      const item = get(id)
      if (!item || item.deleted || result.id !== id) throw new Error('文献已移除或 Read 服务尚未更新。')
      // A rename or a settings change may have completed while parsing the PDF.
      for (const key of ['abstract','title','year','author','noteAbstract'] as const) {
        if (!item[key]) item[key] = result[key] ?? null
      }
      if (item.rating?.revision === result.rating?.revision || !item.rating && !result.rating?.configured)
        item.rating = result.rating
      item.inspected = true
      if (result.noteState) item.noteState = result.noteState
      if (result.citationCount != null) item.citationCount = result.citationCount
      return item
    }).catch(error => {
      failures.set(id, (error as Error).message)
      throw error
    }).finally(() => {
      inspecting.delete(id)
      const item = get(id)
      if (!signal.aborted && item && !item.deleted) publish(item)
    })
    inspecting.set(id, work)
    return work
  }

  const open = enrichmentDialog(root, signal, async (papers, options, stop, progress) => {
    const issues: string[] = []
    let processed = 0, missing = 0, submitted = 0
    ratings.reserve(papers.map(p => p.id))
    const stopped = () => stop.aborted || signal.aborted
    for (const paper of papers) {
      if (stopped()) break
      const { id, name } = paper
      const step = (text: string) => progress((processed + 1) + ' / ' + papers.length + '　' + text + ' · ' + name)
      step('正在读取 PDF 首页')
      try {
        const item = await inspect(id)
        if (stopped()) break
        if (options.ratings) {
          step('正在查询评级')
          const problem = await ratings.lookup(id)
          if (problem) issues.push(name + ' · ' + problem)
        }
        if (stopped()) break
        const approved = options.tasks.get(id)
        const latest = get(id)
        // An automatic subscription can finish while the PDF or rating is
        // being read. Never turn a summary request into a paid second pass.
        if (approved && latest && noteTask(latest) === approved) {
          step(approved === 'citations' ? '正在请小记补充引用' : '正在请小记整理论文和引用')
          const task = await api.summarize(id, signal, approved === 'citations')
          const current = get(id)
          if (current && !signal.aborted) {
            current.noteState = task.noteState
            if (task.citationCount != null) current.citationCount = task.citationCount
            publish(current)
          }
          if (task.noteState === 'waiting' || task.noteState === 'running') submitted++
          else if (task.noteState === 'blocked') issues.push(name + ' · ' + noteStatus.blocked)
        } else if (!item.abstract && !item.noteAbstract) missing++
      } catch (error) {
        issues.push(name + ' · ' + (error as Error).message)
      }
      processed++
    }
    const summary = [stopped() ? '已停止后续任务' : '本地处理结束', '已检查 ' + processed + ' / ' + papers.length + ' 篇']
    if (submitted) summary.push('已交给小记 ' + submitted + ' 篇，完成后可在 Note 的「引用」目录查看引用')
    if (missing) summary.push(missing + ' 篇未识别到摘要')
    if (issues.length) summary.push(issues.length + ' 项需核对。' + issues.slice(0, 2).join('；'))
    return summary.join('，')
  })

  return {
    open,
    observe(item?: Item) {
      window.clearTimeout(timer)
      if (!item || item.inspected !== false || item.deleted || tried.has(item.id)) return
      timer = window.setTimeout(() => {
        if (document.hidden || signal.aborted || tried.has(item.id)) return
        void inspect(item.id).catch(() => { /* Displayed in the details pane. */ })
      }, 350)
    },
    status(item: Item) {
      return failures.get(item.id) || (item.inspected === false ? '正在识别 PDF 首页…' :
        item.noteState ? noteStatus[item.noteState] : '')
    },
  }
}
