import { api, type Item, type NoteTask } from './api'
import { isPluginEnabled } from '../contract'
import './enrichment-dialog.css'

export const noteParts = { summary: '摘要', citations: '引用', both: '摘要和引用' }

export function needsCompletion(item: Item) {
  return item.kind === 'pdf' && !item.deleted && !(item.noteState === 'done' && item.citationCount != null)
}

export function noteTask(item: Item): NoteTask | undefined {
  if (!needsCompletion(item)) return
  if (item.noteState && item.noteState !== 'done') return
  return item.noteMissing ?? (item.noteState === 'done' ? 'citations' : 'both')
}

export function enrichmentDialog(
  root: HTMLElement, signal: AbortSignal, get: (id: string) => Item | undefined,
  run: (items: Item[], options: { ratings: boolean; tasks: ReadonlyMap<string, NoteTask> }, stop: AbortSignal,
    progress: (text: string) => void) => Promise<string>,
) {
  let sync: (() => void) | undefined
  function open(candidates: Item[], single = false) {
    if (signal.aborted || root.querySelector('.rl-enrichment[open]')) return
    let papers = single ? candidates.slice(0, 1) : candidates
    if (!papers.length) return
    const dialog = document.createElement('dialog')
    dialog.className = 'rl-dialog rl-enrichment'
    dialog.setAttribute('aria-label', '补全论文信息')
    dialog.innerHTML = `
      <h2>补全论文信息</h2>
      <section>
        <p>Read 在本机解析 PDF，保留已有信息。摘要和引用齐全的论文会自动跳过。</p>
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
          <button type="button" class="rl-recheck" hidden>重新检测小记</button>
        </div>
      </section>
      <p role="status"></p>
      <footer>
        <small aria-live="polite" hidden></small>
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
    const [cancel, start] = dialog.querySelectorAll<HTMLButtonElement>('footer button')
    const retry = choices.querySelector<HTMLButtonElement>('.rl-recheck')!
    const rating = papers[0]?.rating
    ratings.disabled = !rating?.configured
    ratings.checked = !!rating?.configured && rating.automatic
    if (ratings.disabled) dialog.querySelector('#rl-enrichment-ratings')!.prepend('请先在 Read 设置中配置 easyScholar。')

    const stop = new AbortController()
    const noteHelp = choices.querySelector('#rl-enrichment-note')!
    const checks = new Map<string, HTMLInputElement>()
    const selectedPapers = () => single ? papers : papers.filter(paper => checks.get(paper.id)?.checked)
    // The final click confirms the displayed batch. Selection changes never
    // override an explicit opt-out, even across deselect-all and status polls.
    let useNote = !single
    let ready = false, checking = false, unavailable = ''
    let tasks = new Map<string, NoteTask>()
    function updateCount() {
      if (choices.hidden) return
      const selected = selectedPapers()
      const total = selected.length
      count.textContent = `已选 ${total} / ${papers.length} 篇`
      all.checked = total === papers.length
      all.indeterminate = total > 0 && !all.checked
      const complete = selected.filter(item => !needsCompletion(item)).length
      let citations = 0, summaries = 0
      const next = new Map<string, NoteTask>()
      for (const paper of selected) {
        const task = noteTask(paper)
        if (!task) continue
        if (task === 'citations') citations++
        if (task === 'summary') summaries++
        next.set(paper.id, task)
      }
      tasks = next
      note.disabled = !total || (single && tasks.size > 0 && !ready)
      note.checked = useNote
      ratings.disabled = !rating?.configured || complete === total
      retry.hidden = !tasks.size || !unavailable || checking
      start.disabled = !total || (tasks.size > 0 && note.checked && !ready)
      hint.hidden = !tasks.size || !note.checked || !ready
      hint.textContent = '交给小记 ' + tasks.size + ' 篇，可能产生费用'
      if (!selected.length) noteHelp.textContent = '请先选择论文。'
      else if (complete === total) noteHelp.textContent = '摘要和引用已齐全，本次将跳过全部所选论文。'
      else if (!tasks.size) noteHelp.textContent = selected.some(item => item.noteState === 'blocked')
        ? '有任务需要核对，请在 Note 的「小记自动化」中查看。' : '小记已收到这些论文，无需重复提交。'
      else if (!note.checked && !single) noteHelp.textContent = '本次不提交给小记，不生成中文摘要和引用。'
      else if (ready) {
        const both = tasks.size - citations - summaries
        const actions = [
          both ? '为 ' + both + ' 篇论文生成中文摘要、论文笔记和引用' : '',
          summaries ? '为 ' + summaries + ' 篇论文只补摘要，保留已有引用' : '',
          citations ? '为 ' + citations + ' 篇已整理的论文补充引用' : '',
        ].filter(Boolean)
        noteHelp.textContent = (note.checked ? '小记将' : '勾选后，小记将') + actions.join('，') + '。' +
          (both || citations ? '每篇论文的引用汇总在 Note「引用」下的一份笔记中，可点回论文摘要。' : '') +
          (tasks.size < selected.length ? '其余论文不会重复提交。' : '') +
          '论文内容将发送给小记使用的模型，可能产生费用。'
      } else noteHelp.textContent = unavailable
        ? unavailable + (note.checked ? ' 取消勾选可仅处理文献信息。' : '')
        : '正在检查小记订阅…'
    }
    note.onchange = () => {
      useNote = note.checked
      updateCount()
      if (useNote && !ready && !unavailable) void detect(true)
    }
    function showState(paper: Item) {
      const check = checks.get(paper.id)!
      const badge = check.nextElementSibling!
      const text = !needsCompletion(paper) ? '已齐全 · ' + paper.citationCount + ' 条引用' :
        paper.noteMissing && noteTask(paper) ? '待补' + noteParts[paper.noteMissing] :
        paper.noteState === 'done' ? '可补引用' : paper.noteState === 'blocked' ? '待核对' :
        paper.noteState === 'waiting' ? '已排队' : paper.noteState === 'running' ? '整理中' : ''
      badge.textContent = text
      check.setAttribute('aria-description', text)
    }
    if (single) {
      files.textContent = papers[0].name
    } else {
      for (const paper of papers) {
        const row = document.createElement('label')
        const check = document.createElement('input')
        check.type = 'checkbox'
        check.name = 'paper'
        check.value = paper.id
        check.checked = true
        const state = document.createElement('span')
        state.setAttribute('aria-hidden', 'true')
        row.append(check, paper.name, state)
        list.append(row)
        checks.set(paper.id, check)
        showState(paper)
      }
      all.onchange = () => {
        for (const check of checks.values()) check.checked = all.checked
        updateCount()
      }
      list.onchange = updateCount
    }
    updateCount()
    // Keep completed rows and selections stable as the automatic queue runs.
    sync = () => {
      if (choices.hidden) return
      const remaining: Item[] = []
      for (const {id} of papers) {
        const item = get(id)
        if (item && item.kind === 'pdf' && !item.deleted) {
          remaining.push(item)
          if (!single) showState(item)
        } else {
          checks.get(id)?.parentElement?.remove()
          checks.delete(id)
        }
      }
      papers = remaining
      updateCount()
      if (tasks.size && !ready && !checking && !unavailable) void detect()
      if (!papers.length) {
        choices.hidden = start.hidden = true
        status.textContent = '当前没有待补全的论文。'
        cancel.textContent = '关闭'
      }
    }

    async function detect(activate = !single) {
      if (checking || !tasks.size) return
      checking = true
      unavailable = ''
      updateCount()
      try {
        if (!isPluginEnabled('note')) throw Error('请先在插件管理中启用 Note。')
        const probe = AbortSignal.any([stop.signal, AbortSignal.timeout(30000)])
        let { available } = await api.paperSubscription(probe)
        // The subscription registry can be empty until Note starts. Ask it
        // to check the existing bot; never enable a disabled subscription here.
        if (!available && activate && (single || useNote) && tasks.size && !choices.hidden) {
          const status = await api.checkNote(probe)
          if (status.bot === 'missing') throw Error('请先在 Note 设置中创建小记。')
          if (status.bot === 'conflict') throw Error('请在 Orca 中核对同名的小记。')
          if (status.bot !== 'ready') throw Error('请在 Agent 启动 Orca 后台，确认小记可用，再重新检测。')
          if (!status.papers) throw Error('请在「小记自动化」中开启「Read 新论文摘要」。')
          available = (await api.paperSubscription(probe)).available
        }
        ready = available
        if (!ready) unavailable = '请启动 Note，确认小记可用，并在「小记自动化」中开启「Read 新论文摘要」。'
      } catch (error) {
        unavailable = (error as Error).name === 'TimeoutError' ? '检测小记超时，请重新检测。' : (error as Error).message
      } finally {
        checking = false
        if (!stop.signal.aborted) updateCount()
      }
    }
    retry.onclick = () => void detect(true)
    void detect()
    function abort() {
      stop.abort()
      dialog.close()
    }
    signal.addEventListener('abort', abort, { once: true })
    dialog.onclose = () => {
      sync = undefined
      stop.abort()
      dialog.remove()
      signal.removeEventListener('abort', abort)
    }
    cancel.onclick = () => dialog.close()
    start.onclick = async () => {
      const selected = selectedPapers()
      if (!selected.length || start.disabled) return
      start.disabled = start.hidden = choices.hidden = true
      hint.textContent = '停止后续不会撤销已提交的任务。'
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
  return { open, sync: () => sync?.() }
}
