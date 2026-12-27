import { api, type Item } from './api'
import './enrichment-dialog.css'

type NoteTask = 'summary' | 'citations'

export function noteTask(item: Item): NoteTask | undefined {
  if (item.deleted || item.kind !== 'pdf' || item.citationCount != null) return
  if (item.noteState === 'done') return 'citations'
  if (!item.noteState) return 'summary'
}

export function enrichmentDialog(
  root: HTMLElement, signal: AbortSignal,
  run: (items: Item[], options: { ratings: boolean; tasks: ReadonlyMap<string, NoteTask> }, stop: AbortSignal,
    progress: (text: string) => void) => Promise<string>,
) {
  return (candidates: Item[], single = false) => {
    if (signal.aborted || root.querySelector('.rl-enrichment[open]')) return
    const papers = single ? candidates.slice(0, 1) : candidates
    const dialog = document.createElement('dialog')
    dialog.className = 'rl-dialog rl-enrichment'
    dialog.setAttribute('aria-label', '补全论文信息')
    dialog.innerHTML = `
      <h2>补全论文信息</h2>
      <section>
        <p>Read 在本机解析 PDF，补全摘要、年份和发表来源，保留已有信息。</p>
        <div class="rl-enrichment-files">
          <header><label><input type="checkbox" name="all">全选</label><span aria-live="polite"></span></header>
          <div class="rl-enrichment-list"></div>
        </div>
        <div>
          <label><input type="checkbox" name="ratings" aria-describedby="rl-enrichment-ratings">查询 easyScholar 期刊评级</label>
          <p id="rl-enrichment-ratings">按需向 Crossref 发送 DOI，向 easyScholar 发送刊名或会议名。</p>
        </div>
        <div>
          <label><input type="checkbox" name="note" disabled aria-describedby="rl-enrichment-note">请小记整理论文</label>
          <p id="rl-enrichment-note" aria-live="polite">正在检查小记订阅…</p>
        </div>
      </section>
      <p role="status"></p>
      <footer>
        <small hidden>停止后续不会撤销已提交的任务。</small>
        <button type="button">取消</button>
        <button type="button" class="rl-primary">开始补全</button>
      </footer>`
    const choices = dialog.querySelector('section')!
    const files = choices.querySelector<HTMLElement>('.rl-enrichment-files')!
    const list = files.querySelector<HTMLElement>('.rl-enrichment-list')!
    const count = files.querySelector('span')!
    const [all, ratings, note] = choices.querySelectorAll('input')
    const status = dialog.querySelector<HTMLElement>('[role="status"]')!
    const hint = dialog.querySelector('small')!
    const [cancel, start] = dialog.querySelectorAll('button')
    const rating = papers[0]?.rating
    ratings.disabled = !rating?.configured
    ratings.checked = !!rating?.configured && rating.automatic
    if (ratings.disabled) dialog.querySelector('#rl-enrichment-ratings')!.prepend('请先在 Read 设置中配置 easyScholar。')

    const stop = new AbortController()
    const noteHelp = choices.querySelector('#rl-enrichment-note')!
    const checks: HTMLInputElement[] = []
    const selectedPapers = () => single ? papers : papers.filter((_, i) => checks[i].checked)
    let ready = false
    let unavailable = '正在检查小记订阅…'
    let tasks = new Map<string, NoteTask>()
    function updateNote() {
      const selected = selectedPapers()
      let citations = 0
      const next = new Map<string, NoteTask>()
      for (const paper of selected) {
        const task = noteTask(paper)
        if (!task) continue
        if (task === 'citations') citations++
        next.set(paper.id, task)
        // Adding a billable task requires a fresh opt-in. Narrowing the list does not.
        if (tasks.get(paper.id) !== task) note.checked = false
      }
      tasks = next
      note.disabled = !ready || !tasks.size
      if (note.disabled) note.checked = false
      if (!selected.length) noteHelp.textContent = '请先选择论文。'
      else if (!tasks.size) noteHelp.textContent = selected.every(item => item.citationCount)
        ? '所选论文已有引用，可在 Note 的「引用」目录查看，无需重复提交。'
        : '小记已收到这些论文，无需重复提交。'
      else if (ready) {
        const summary = tasks.size - citations
        const actions = [
          summary ? '为 ' + summary + ' 篇论文生成中文摘要、论文笔记和引用' : '',
          citations ? '为 ' + citations + ' 篇已整理的论文补充引用' : '',
        ].filter(Boolean)
        noteHelp.textContent = '小记将' + actions.join('，') + '。每篇论文的引用汇总在 Note「引用」下的一份笔记中，可点回论文摘要。' +
          (tasks.size < selected.length ? '其余论文不会重复提交。' : '') +
          '论文内容将发送给小记使用的模型，可能产生费用。'
      } else noteHelp.textContent = unavailable
    }
    if (single || !papers.length) {
      files.textContent = papers[0]?.name ?? '没有可补全的 PDF。'
      start.disabled = !papers.length
      updateNote()
    } else {
      for (const paper of papers) {
        const row = document.createElement('label')
        const check = document.createElement('input')
        check.type = 'checkbox'
        check.name = 'paper'
        check.value = paper.id
        check.checked = true
        row.append(check, paper.name)
        if (paper.noteState === 'done') {
          const state = document.createElement('span')
          state.textContent = paper.citationCount == null ? '可补引用' : paper.citationCount + ' 条引用'
          state.setAttribute('aria-hidden', 'true')
          check.setAttribute('aria-description', state.textContent)
          row.append(state)
        }
        list.append(row)
        checks.push(check)
      }
      function updateCount() {
        const total = checks.filter(check => check.checked).length
        count.textContent = `已选 ${total} / ${papers.length} 篇`
        all.checked = total === papers.length
        all.indeterminate = total > 0 && !all.checked
        start.disabled = !total
        updateNote()
      }
      all.onchange = () => {
        for (const check of checks) check.checked = all.checked
        updateCount()
      }
      list.onchange = updateCount
      updateCount()
    }

    if (tasks.size) {
      void api.paperSubscription(stop.signal).then(({available}) => {
        if (stop.signal.aborted) return
        ready = available
        unavailable = '请启动 Note，确认小记可用，并在「小记自动化」中开启「Read 新论文摘要」。'
        updateNote()
      }).catch(error => {
        if (stop.signal.aborted) return
        unavailable = (error as Error).message
        updateNote()
      })
    }
    function abort() {
      stop.abort()
      dialog.close()
    }
    signal.addEventListener('abort', abort, { once: true })
    dialog.onclose = () => {
      stop.abort()
      dialog.remove()
      signal.removeEventListener('abort', abort)
    }
    cancel.onclick = () => dialog.close()
    start.onclick = async () => {
      const selected = selectedPapers()
      if (!selected.length || start.disabled) return
      start.disabled = start.hidden = choices.hidden = true
      hint.hidden = false
      status.textContent = `正在补全 ${selected.length} 篇论文…`
      dialog.oncancel = event => event.preventDefault()
      cancel.textContent = '停止后续'
      cancel.onclick = () => {
        cancel.disabled = true
        status.textContent = '正在停止，等待当前任务结束…'
        stop.abort()
      }
      cancel.focus()
      try {
        status.textContent = await run(selected, { ratings: ratings.checked, tasks: note.checked ? tasks : new Map() }, stop.signal,
          text => { if (!stop.signal.aborted) status.textContent = text })
      } catch (error) {
        if (stop.signal.aborted && error instanceof Error && error.name === 'AbortError') {
          status.textContent = '已停止后续任务。已提交的任务不会撤销。'
        } else {
          status.classList.add('rl-danger')
          status.textContent = error instanceof Error && error.message || '未能补全论文信息，请稍后重试。'
        }
      }
      if (signal.aborted) return
      dialog.oncancel = null
      hint.hidden = true
      cancel.textContent = '关闭'
      cancel.disabled = false
      cancel.onclick = () => dialog.close()
      cancel.focus()
    }
    root.append(dialog)
    dialog.showModal()
  }
}
