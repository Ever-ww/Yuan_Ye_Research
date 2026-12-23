import { Download, Package } from 'lucide'
import { getCompilers, type CompilerInfo } from './preview/client'
import { api, button, dialog, div, el, icon, link, notify, run } from './ui'
import './tinytex.css'

type Install = NonNullable<CompilerInfo['tinytex']>
type Continue = { root: HTMLElement; signal: AbortSignal; build: () => unknown }
const phases: Partial<Record<Install['state'], string>> = {
  downloading: '正在下载安装包',
  verifying: '正在校验安装包',
  extracting: '正在解压 TinyTeX',
  checking: '正在检查编译环境',
}

// One Write worker handles installation for all paper tabs. Closing a dialog or
// switching tabs only detaches its view, never submits a cancellation.
const listeners = new Set<() => void>()
let info: CompilerInfo | undefined
let request: Promise<CompilerInfo> | undefined
let command: 'install' | 'cancel' | undefined
let resume: (Continue & {id: string}) | undefined
let failure = ''
let timer = 0

function phase() {
  if (command) return command === 'install' ? '正在准备下载' : '正在取消下载'
  return info?.tinytex && phases[info.tinytex.state]
}

function render() {
  clearTimeout(timer)
  for (const update of listeners) update()
  if (request || failure) return
  if (resume?.signal.aborted || resume?.id !== info?.tinytex?.id) resume = undefined
  if (phase()) {
    // A project showing its existing PDF has no setup card to observe progress.
    if (listeners.size || resume) timer = window.setTimeout(() => void detect().catch(() => {}), 750)
    return
  }
  const next = resume
  resume = undefined
  if (!next || info?.tinytex?.state !== 'ready') return
  // Never take focus from a different project, modal or the practice workspace.
  if (next.root.getClientRects().length && !document.querySelector('dialog[open], [data-tour-running]')) run(next.build)
}

function watch(update: () => void) {
  listeners.add(update)
  if (phase() && !request) render()
  else update()
  return () => {
    listeners.delete(update)
    if (!listeners.size && !resume) clearTimeout(timer)
  }
}

function track(task: Promise<CompilerInfo>, after?: Continue) {
  const current = task.then(data => {
    if (request === current) {
      info = data
      if (after && data.tinytex?.id && !after.signal.aborted) {
        resume = { ...after, id: data.tinytex.id }
      }
    }
    return data
  }).catch(error => {
    if (request === current) {
      failure = '未能确认编译环境，请重新检测。'
      resume = undefined
    }
    throw error
  }).finally(() => {
    if (request !== current) return
    command = request = undefined
    render()
  })
  failure = ''
  request = current
  clearTimeout(timer)
  if (command) render()
  return current
}

export function detect() {
  return request ?? track(getCompilers(AbortSignal.timeout(12000)))
}

function submit(action: 'install' | 'cancel', after?: Continue) {
  if (command || failure || !info?.tinytex?.supported) return
  if (action === 'install' ? phase() : info.tinytex.state !== 'downloading') return
  command = action
  const body = action === 'cancel' ? {id: info.tinytex.id} : {}
  void track(api<CompilerInfo>('/tinytex/' + action, body, 'POST', AbortSignal.timeout(20000)), after)
    .catch(notify)
}

function bytes(count: number) {
  return (count / 1048576).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + ' MB'
}

function meter() {
  const label = el('strong', 'ww-grow')
  const percent = el('strong')
  const bar = el('progress')
  const amount = el('span', 'ww-grow')
  const speed = el('span')
  const node = div('ww-tex-meter', div('ww-row', icon(Download), label, percent), bar, div('ww-row', amount, speed))
  bar.setAttribute('aria-label', 'TinyTeX 安装进度')
  return { node, update() {
    const job = info?.tinytex
    const recording = job?.state === 'checking' && !!job.recorded
    label.textContent = recording ? '正在生成卸载清单' : phase() ?? ''
    const downloading = !command && job?.state === 'downloading'
    if (downloading && job.total > 0) {
      bar.value = Math.min(1, job.downloaded / job.total)
      percent.textContent = Math.floor(bar.value * 100) + '%'
    } else {
      bar.removeAttribute('value')
      percent.textContent = ''
    }
    amount.textContent = recording ? '已记录 ' + job.recorded + ' 个文件' :
      downloading ? bytes(job.downloaded) + (job.total ? ' / ' + bytes(job.total) : '') : ''
    speed.textContent = downloading && job.speed ? bytes(job.speed) + '/s' : ''
  } }
}

function heading(title: string, text: string, recommended = false) {
  const name = el('strong', '', title)
  if (recommended) name.append(el('span', '', '推荐'))
  return div('ww-tex-heading', div('', icon(Package, 24)), div('', name, el('p', '', text)))
}

function unavailable(job?: Install) {
  return job ? '此系统暂不支持一键安装，请安装本机 LaTeX 编译器。' : '请更新并重启 YY 后台以使用一键安装。'
}

// Manual compile asks first. Direct setup from preview or settings starts the
// same operation in one click but never runs a project's source on its own.
export function installTinyTeX(after?: Continue) {
  const modal = dialog('配置 LaTeX 编译器', 'ww-tex-dialog')
  const { d, body, foot, close } = modal
  const title = d.querySelector('.ww-header strong')!
  const setTitle = (text: string) => {
    title.textContent = text
    d.setAttribute('aria-label', text)
  }
  const check = el('input')
  check.type = 'checkbox'
  check.checked = true
  const progress = meter()
  const cancel = button('取消下载', undefined, () => submit('cancel'), false, 'outline')
  const background = button('后台运行', undefined, close, false, 'primary')
  const start = () => submit('install', check.checked ? after : undefined)
  let started = !!phase()
  // The user may also press Compile after starting setup from the preview.
  if (started && after && info?.tinytex?.id) resume = { ...after, id: info.tinytex.id }
  const update = () => {
    if (!d.open) return
    const job = info?.tinytex
    if (failure) {
      setTitle('检测编译环境')
      body.replaceChildren(el('p', '', failure))
      foot.replaceChildren(button('关闭', undefined, close), button('重新检测', undefined, detect, false, 'primary'))
    } else if (phase()) {
      started = true
      setTitle('正在安装 TinyTeX')
      progress.update()
      cancel.hidden = command === 'install' || job?.state !== 'downloading'
      cancel.disabled = !!command
      if (!progress.node.isConnected) {
        body.replaceChildren(progress.node, el('p', 'muted',
          after && check.checked ? '可在后台安装。留在当前项目，完成后将继续编译。' : '可在后台继续安装，安装完成后即可编译。'))
        foot.replaceChildren(cancel, background)
        background.focus()
      }
    } else if (info?.engines.length || (started && job?.state === 'cancelled')) {
      close()
      if (!resume) notify(job?.state === 'cancelled' ? '已取消下载。' : '已检测到编译器。')
    } else if (!job?.supported) {
      body.replaceChildren(el('p', '', unavailable(job)),
        link('TinyTeX 安装说明 ↗', 'https://github.com/rstudio/tinytex-releases#installation'))
      foot.replaceChildren(button('关闭', undefined, close), button('重新检测', undefined, detect, false, 'primary'))
    } else {
      const failed = job.state === 'error'
      setTitle(failed ? 'TinyTeX 安装失败' : '配置 LaTeX 编译器')
      body.replaceChildren(el('p', '', failed ? job.error || '安装失败，请重试。' : '未检测到本机编译器，暂时无法生成 PDF。'),
        heading('TinyTeX', 'YY 将自动下载并配置编译环境。请预留 2 GB 磁盘空间。', true))
      if (after) {
        const option = el('label', 'ww-row')
        option.append(check, '安装完成后继续编译当前项目')
        body.append(option)
      }
      foot.replaceChildren(button('取消', undefined, close, false, 'outline'),
        button(failed ? '重试' : '一键下载并安装', Download, start, true, 'primary'))
    }
  }
  const stop = watch(update)
  d.addEventListener('close', stop, { once: true })
  if (!after && !started) start()
}

export function compilerCard(container: HTMLElement, settings = false) {
  const previous = [...container.childNodes]
  const card = div('ww-tex-card')
  const retry = button('重新检测', undefined, async () => {
    retry.disabled = true
    try {
      const result = await detect()
      notify(result.engines.length ? '已检测到编译器。' : '尚未检测到编译器。')
    } finally { retry.disabled = false }
  }, false, 'outline')
  const install = button('一键安装 TinyTeX', Download, () => installTinyTeX(), true, 'primary')
  const view = button('查看进度', undefined, () => installTinyTeX(), false, 'outline')
  const progress = meter()
  const stop = watch(() => {
    const job = info?.tinytex
    if (failure) {
      card.replaceChildren(el('p', '', failure), div('ww-tex-actions', retry))
    } else if (phase()) {
      progress.update()
      if (!card.contains(progress.node)) card.replaceChildren(progress.node, div('ww-tex-actions', view))
    } else if (info && !info.engines.length && !job?.supported) {
      card.replaceChildren(heading('未检测到 LaTeX 编译器', unavailable(job)), div('ww-tex-actions', retry,
        button('安装说明', undefined, () => installTinyTeX(), false, 'outline')))
    } else if (info && !info.engines.length && job?.supported) {
      const failed = job.state === 'error'
      const title = failed ? 'TinyTeX 安装失败' : '未检测到 LaTeX 编译器'
      const text = failed ? job.error || '请检查网络后重试。' : '安装 TinyTeX 后即可编译并预览 PDF。'
      const action = failed ? button('重试', Download, () => installTinyTeX(), true, 'primary') : install
      card.replaceChildren(heading(title, text), div('ww-tex-actions', retry, action))
    } else if (settings) {
      const detail = !info ? '正在检测本机编译环境…' : '已检测到 ' + info.engines.join('、') + '。'
      container.replaceChildren(el('p', '', detail), div('ww-row wrap', retry,
        link('TinyTeX ↗', 'https://github.com/rstudio/tinytex-releases#installation'),
        link('MiKTeX ↗', 'https://miktex.org/download'), link('TeX Live ↗', 'https://tug.org/texlive/')))
      return
    } else {
      container.replaceChildren(...previous)
      return
    }
    if (card.parentElement !== container) container.replaceChildren(card)
  })
  void detect().catch(() => {})
  return stop
}
