import { api, type Item } from './api'
import './enrichment-dialog.css'

export function enrichmentDialog(
  root: HTMLElement, signal: AbortSignal,
  run: (items: Item[], options: { ratings: boolean; note: boolean }, stop: AbortSignal,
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

    const checks: HTMLInputElement[] = []
    if (single || !papers.length) {
      files.textContent = papers[0]?.name ?? '没有可补全的 PDF。'
      start.disabled = !papers.length
    } else {
      for (const paper of papers) {
        const row = document.createElement('label')
        const check = document.createElement('input')
        check.type = 'checkbox'
        check.name = 'paper'
        check.value = paper.id
        check.checked = true
        row.append(check, paper.name)
        list.append(row)
        checks.push(check)
      }
      function updateCount() {
        const total = checks.filter(check => check.checked).length
        count.textContent = `已选 ${total} / ${papers.length} 篇`
        all.checked = total === papers.length
        all.indeterminate = total > 0 && !all.checked
        start.disabled = !total
      }
      all.onchange = () => {
        for (const check of checks) check.checked = all.checked
        updateCount()
      }
      list.onchange = updateCount
      updateCount()
    }

    const stop = new AbortController()
    const noteHelp = choices.querySelector('#rl-enrichment-note')!
    if (papers.every(item => item.noteState === 'done')) {
      noteHelp.textContent = '小记已整理过这些论文，不会重复提交。'
    } else {
      void api.paperSubscription(stop.signal).then(({available}) => {
        note.disabled = !available
        noteHelp.textContent = available
          ? '小记会生成中文摘要并在 Note 创建论文笔记。论文原文会发送给模型，可能产生费用。已整理的论文会跳过。'
          : '请启动 Note，确认小记可用，并在「小记自动化」中开启「Read 新论文摘要」。'
      }).catch(error => {
        if (!stop.signal.aborted) noteHelp.textContent = (error as Error).message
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
      const selected = single ? papers : papers.filter((_, i) => checks[i].checked)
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
        status.textContent = await run(selected, { ratings: ratings.checked, note: note.checked }, stop.signal,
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
