import { createLiveControls, liveQuestions } from './orca-live'
import { agentDestination } from '../../shared/orca'
import { botSkillList } from '../../shared/bot-skills'
import { openXiaoshiSetup, refreshXiaoshi, watchXiaoshi } from './xiaoshi'

// The reader and the settings dialog use the same per-Bot connection.
// Expanding a section only checks its status, never requests a pairing.
export function botMode(row: HTMLDetailsElement, signal: AbortSignal, kind: 'ask' | 'translate') {
  const controls = document.createElement('div')
  const live = (kind === 'ask' ? liveQuestions.createLiveControls : createLiveControls)(controls, signal)
  function sync() {
    live.show(row.open && controls.isConnected)
  }
  row.addEventListener('toggle', sync, { signal })
  return (parent: HTMLElement, ready: boolean) => {
    if (!ready) {
      controls.remove()
      live.feedback.remove()
    } else if (controls.parentNode !== parent) parent.append(controls, live.feedback)
    sync()
  }
}

export function configureXiaoshi(row: HTMLDetailsElement, links: HTMLElement, signal: AbortSignal) {
  const tag = row.querySelector<HTMLElement>('.rs-state')!
  tag.textContent = '正在检测…'
  const form = document.createElement('form')
  form.setAttribute('aria-label', 'Orca · 小释 配置')
  form.innerHTML = `
    <fieldset>
      <strong hidden></strong>
      <p class="rs-description">正在检测小释…</p>
      <p class="rs-context" hidden></p>
      <div class="rs-actions">
        <button type="button" class="rs-primary">重新检测</button>
        <button type="button" class="rs-create-bot" aria-haspopup="dialog" hidden>创建小释</button>
      </div>
    </fieldset>
    <p class="rs-result" role="status"></p>`
  row.append(form)
  const body = form.querySelector('fieldset')!
  body.prepend(links)
  const destination = body.querySelector('strong')!
  const description = body.querySelector('.rs-description')!
  const context = body.querySelector<HTMLElement>('.rs-context')!
  const actions = body.querySelector<HTMLElement>('.rs-actions')!
  const [refresh, create] = body.querySelectorAll('button')
  const result = form.querySelector<HTMLElement>('.rs-result')!
  const mode = botMode(row, signal, 'ask')
  const skills = botSkillList('explain', row, signal)
  actions.before(skills.host)
  watchXiaoshi(signal, info => {
    const ready = info.state === 'ready'
    const missing = info.state === 'missing'
    tag.classList.toggle('rs-ready', ready)
    tag.textContent = ready ? 'Orca 原生 Bot' : missing ? '未创建' : '暂不可用'
    destination.hidden = !ready
    destination.textContent = ready ? agentDestination(info.agent, info.model, '小释') : ''
    description.textContent = ready
      ? '小释解答论文选段中的问题。模型、推理强度和权限跟随 Orca 中的「小释」。修改后可重新检测。'
      : info.hint || (missing ? '创建小释后即可在论文中选中文字提问。' : '请检查本机 Orca 后重新检测。')
    context.hidden = !ready
    context.textContent = info.paperContext
      ? '提问时会发送选段、问题、论文信息和本机 PDF 路径。小释可按权限查阅原文，必要时联网检索相关文献。'
      : '提问时会发送选段和问题。'
    create.hidden = !missing
    refresh.classList.toggle('rs-primary', !missing)
    create.classList.toggle('rs-primary', missing)
    mode(actions, ready)
    result.textContent = ''
  })
  refresh.onclick = async () => {
    skills.refresh()
    body.disabled = true
    result.dataset.state = 'pending'
    result.textContent = '正在检测小释…'
    try {
      const info = await refreshXiaoshi()
      if (signal.aborted) return
      if (info.state === 'ready') await liveQuestions.refreshLive()
      result.dataset.state = 'ok'
      result.textContent = info.state === 'ready' ? '小释已就绪。' : ''
    } finally { body.disabled = false }
  }
  create.onclick = async () => {
    body.disabled = true
    result.textContent = ''
    try {
      await openXiaoshiSetup(row, signal)
      skills.refresh()
    } catch {
      result.dataset.state = 'error'
      result.textContent = '无法打开创建窗口，请刷新工作台后重试。'
    } finally {
      body.disabled = false
      if (!signal.aborted) (create.hidden ? refresh : create).focus({ preventScroll: true })
    }
  }
}
