import { api, sameNote, type Item } from './api'
import { enrichmentDialog, needsCompletion, noteParts, noteTask } from './enrichment-dialog'
import type { createRatingPanel } from './rating-panel'

const noteStatus = {
  waiting: '等待小记整理',
  running: '小记正在整理论文',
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
    const prior = { ...get(id) }
    const work = api.complete(id, signal).then(result => {
      const item = get(id)
      if (!item || item.deleted || result.id !== id) throw new Error('文献已移除或 Read 服务尚未更新。')
      // A rename or a settings change may have completed while parsing the PDF.
      for (const key of ['title','year','author'] as const) {
        if (!item[key]) item[key] = result[key] ?? null
      }
      if (item.rating?.revision === result.rating?.revision || !item.rating && !result.rating?.configured)
        item.rating = result.rating
      item.inspected = true
      // A deletion can clear either field. Do not undo a newer refresh or
      // change the approved task while a first-page scan is in flight.
      if (sameNote(prior, item)) {
        if (prior.abstract === item.abstract) item.abstract = result.abstract
        item.noteState = result.noteState
        item.noteMissing = result.noteMissing
        item.noteAbstract = result.noteAbstract
        item.citationCount = result.citationCount
      }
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

  const dialog = enrichmentDialog(root, signal, get, async (papers, options, stop, progress) => {
    const issues: string[] = []
    let processed = 0, missing = 0, submitted = 0
    let complete = 0, active = 0, pending = 0, citations = 0, summaries = 0
    ratings.reserve(papers.filter(needsCompletion).map(p => p.id))
    const stopped = () => stop.aborted || signal.aborted
    for (const paper of papers) {
      if (stopped()) break
      const { id, name } = paper
      const step = (text: string) => progress((processed + 1) + ' / ' + papers.length + '　' + text + ' · ' + name)
      try {
        const before = get(id)
        if (!before || before.deleted) throw Error('文献已移除')
        if (!needsCompletion(before)) {
          complete++
          processed++
          continue
        }
        const approved = options.tasks.get(id)
        step('正在读取 PDF 首页')
        try {
          await inspect(id)
        } catch (error) {
          // A failed first-page extraction need not prevent an approved
          // native read. The enqueue endpoint independently verifies the PDF.
          if (!approved) throw error
          issues.push(name + ' · 首页识别失败，' + (error as Error).message)
        }
        if (stopped()) break
        const latest = get(id)
        // A subscription can finish during the scan. Never turn a summary
        // request into a second paid pass.
        if (approved && latest && noteTask(latest) === approved) {
          step('正在请小记补全' + noteParts[approved])
          const prior = { ...latest }
          const task = await api.summarize(id, signal, approved)
          const current = get(id)
          if (current && !signal.aborted && sameNote(prior, current)) {
            current.noteState = task.noteState
            current.noteMissing = undefined
            if (task.citationCount != null) current.citationCount = task.citationCount
            publish(current)
          }
          if (task.noteState === 'waiting' || task.noteState === 'running') submitted++
          else if (task.noteState === 'blocked') issues.push(name + ' · ' + noteStatus.blocked)
          else if (task.citationCount != null) complete++
          else citations++
        } else if (!latest || latest.deleted) issues.push(name + ' · 文献已移除')
        else if (latest.noteState === 'blocked') issues.push(name + ' · ' + noteStatus.blocked)
        else if (latest.noteState === 'waiting' || latest.noteState === 'running') active++
        else if (!needsCompletion(latest)) complete++
        else if (noteTask(latest) === 'citations') citations++
        else if (noteTask(latest) === 'summary') summaries++
        else {
          pending++
          if (!latest.abstract && !latest.noteAbstract) missing++
        }
      } catch (error) {
        issues.push(name + ' · ' + (error as Error).message)
      }
      const current = get(id)
      if (options.ratings && !stopped() && current && needsCompletion(current)) {
        step('正在查询评级')
        const problem = await ratings.lookup(id).catch(error => (error as Error).message)
        if (problem) issues.push(name + ' · ' + problem)
      }
      processed++
    }
    const summary = [(stopped() ? '已停止后续任务，' : '') + '已检查 ' + processed + ' / ' + papers.length + ' 篇']
    if (submitted) summary.push('已交给小记 ' + submitted + ' 篇，完成后可在 Note 查看。')
    if (active) summary.push(active + ' 篇已排队或正在整理，未重复提交。')
    if (complete) summary.push(complete + ' 篇摘要和引用已齐全，已跳过。')
    if (pending || citations || summaries) {
      const tasks = [pending && pending + ' 篇待整理', summaries && summaries + ' 篇只缺摘要', citations && citations + ' 篇只缺引用'].filter(Boolean)
      summary.push(tasks.join('，') + '。本次未提交给小记，可勾选「请小记整理论文」后确认补全。')
    }
    if (missing) summary.push(missing + ' 篇未识别到摘要')
    if (issues.length) summary.push(issues.length + ' 项需核对。' + issues.slice(0, 2).join('；'))
    return summary.join('\n')
  })

  return {
    ...dialog,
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
