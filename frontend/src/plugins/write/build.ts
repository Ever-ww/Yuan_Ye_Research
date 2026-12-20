import { ChevronDown, CircleAlert, Play, ScrollText } from 'lucide'
import {
  ask,
  button,
  dialog,
  div,
  el,
  get,
  label,
  link,
  notify,
  popover,
  run,
  select,
  set,
  type Project,
} from './ui'
import { compile, getCompilers, buildInfo, lastGoodPdf, type BuildResult } from './preview/client'
import { engines, tinyTeX } from './settings'

interface Hooks {
  project: () => Project
  flush: () => Promise<void>
  render: (result: BuildResult) => Promise<void>
  source: (path: string, line: number) => Promise<void>
  fix: (data: BuildResult) => void
}
export function createBuild(root: HTMLElement, hooks: Hooks) {
  const id = hooks.project().id
  const ac = new AbortController()
  let stopOnError = get<boolean>(id + '.stopOnError', false)
  let chosen = get<string>(id + '.engine', get('engine', 'auto')),
    result: BuildResult | undefined
  let auto = false,
    trusted = false,
    timer = 0,
    busy = false,
    queued = false,
    blocked = false
  const log = button('编译日志', ScrollText, showLog)
  const start = button('编译', Play, () => build(), true, 'primary')
  const more = button('编译设置', ChevronDown, options, false, 'primary')
  const toolbar = div('ww-row ww-run', start, more)
  log.dataset.guide = 'write-log'
  start.dataset.guide = 'write-compile'
  more.dataset.guide = 'write-compile-settings'
  function install() {
    const { body, foot, close } = dialog('配置 LaTeX 编译器', 'ww-small')
    body.append(
      el('p', '', '没有可用的本地编译器。安装 TinyTeX、MiKTeX 或 TeX Live 后重启 YY 并重新检测。项目和源码会保留。'),
      tinyTeX(),
      link('下载 MiKTeX ↗', 'https://miktex.org/download'),
      link('安装 TeX Live ↗', 'https://tug.org/texlive/'),
    )
    foot.append(
      button('关闭', undefined, close),
      button(
        '重新检测',
        undefined,
        async () => {
          if ((await getCompilers()).engines.length) {
            close()
            notify('已检测到编译器。')
          } else notify('未检测到编译器。若刚更新 PATH，请重启 YY。')
        },
        false,
        'primary',
      ),
    )
  }
  let logView: ReturnType<typeof dialog> | undefined
  async function showLog(expected?: string) {
    const data = result ?? (await buildInfo(id))
    if (expected && (!data.log || data.revision !== expected)) return notify('当前没有这次答复对应的编译日志。')
    if (ac.signal.aborted) return
    if (!logView?.d.open) {
      logView = dialog('编译日志')
      logView.d.addEventListener('close', () => { logView = undefined }, {once:true})
    }
    displayLog(logView, data)
  }
  function displayLog({body, foot, close}: ReturnType<typeof dialog>, data: BuildResult) {
    body.replaceChildren()
    foot.replaceChildren()
    const title = data.previewWithErrors ? '已生成预览，排版仍有错误' :
      data.ok ? '编译成功' : data.log ? '编译未通过' : '还没有编译记录'
    body.append(el('strong', '', title))
    if (data.previewWithErrors) {
      body.append(el('p', '', '编译器跳过了部分错误，内容可能缺失。请按下方提示修正后再使用这份 PDF。'))
    }
    if (!data.ok && data.hasLastGood) {
      const download = el('a', '', '下载上次编译成功的 PDF')
      download.href = lastGoodPdf(id)
      download.download = 'paper-last-good.pdf'
      body.append(download)
    }
    const issues = div('ww-list')
    for (const issue of data.issues) {
      if (issue.path && issue.line > 0) {
        issues.append(
          button(
            issue.path + ' · ' + issue.line + '  ' + issue.message,
            CircleAlert,
            () => {
              close()
              return hooks.source(issue.path, issue.line)
            },
            true,
          ),
        )
      } else issues.append(el('p', '', issue.message))
      if (issue.dependencyHint) issues.append(el('p', '', issue.dependencyHint))
    }
    if (issues.childElementCount) body.append(issues)
    if (data.log) body.append(el('pre', '', data.log))
    foot.append(button('关闭', undefined, close))
    if (data.log && !data.ok) {
      if (data.issues.some((issue) => issue.dependencyHint)) {
        foot.append(
          button('重新编译', Play, () => {
            close()
            return build()
          }, true, 'primary'),
        )
      }
      foot.append(
        button(
          '请小编修复',
          undefined,
          () => {
            close()
            hooks.fix(data)
          },
          false,
          'primary',
        ),
      )
    }
  }
  async function permission() {
    if (!trusted)
      trusted = !!(await ask(
        '编译当前项目',
        null,
        '请确认你信任这个项目的模板与源码。Write 会在临时副本中运行本机 LaTeX，关闭外部命令。编译工具仍能访问本机资源。本次打开期间不再重复询问。',
        '信任并编译',
      ))
    return trusted
  }
  function schedule() {
    clearTimeout(timer)
    if (auto) timer = window.setTimeout(() => run(() => build(true)), 1250)
  }
  function lock(value: boolean) {
    blocked = value
    if (blocked) clearTimeout(timer)
    start.disabled = busy || blocked
  }
  async function present(data: BuildResult) {
    result = data
    log.classList.toggle('active', !data.ok && !!data.log)
    if (logView?.d.open) displayLog(logView, data)
    await hooks.render(data)
  }
  async function build(quiet = false) {
    clearTimeout(timer)
    if (blocked) {
      if (!quiet) notify('请等待小编完成任务后再编译。')
      return
    }
    if (busy) {
      queued = true
      return
    }
    busy = true
    start.disabled = true
    start.lastChild!.textContent = '编译中'
    try {
      await hooks.flush()
      const { engines: list } = await getCompilers(ac.signal)
      if (!list.length) {
        if (!quiet) install()
        return
      }
      const main = hooks.project().main
      if (!main) throw Error('请先在项目文件中设置主文件。')
      const engine = chosen === 'auto' ? list[0] : chosen
      if (!list.includes(engine)) throw Error('所选编译器不可用，请从编译设置中切换。')
      if (!(await permission())) return
      await hooks.flush()
      if (blocked) return
      clearTimeout(timer)
      const data = await compile(id, hooks.project().revision, engine, stopOnError, !quiet, ac.signal)
      await present(data)
      if (data.ok && !quiet) root.dispatchEvent(new CustomEvent('write:compiled', { bubbles: true }))
      if (!data.ok && !data.previewWithErrors) {
        if (!quiet) await showLog()
        else notify('编译失败，可查看编译日志。')
      }
      return data
    } finally {
      busy = false
      start.disabled = blocked
      start.lastChild!.textContent = '编译'
      if (queued && !ac.signal.aborted) {
        queued = false
        run(() => build(true))
      }
    }
  }
  async function options() {
    const pop = popover(root, more, 'ww-build-options')
    pop.style.width = '280px'
    const { engines: list, install: url } = await getCompilers(ac.signal)
    const engine = select(
      '编译器',
      [
        ['auto', '自动选择'],
        ...engines.map(([id, name]) => [id, name + (list.includes(id) ? '' : ' · 未安装')] as [string, string]),
      ],
      chosen,
    )
    const strict = el('input')
    strict.type = 'checkbox'
    strict.checked = stopOnError
    strict.onchange = () => {
      stopOnError = strict.checked
      set(id + '.stopOnError', stopOnError)
    }
    const strictLabel = el('label', 'ww-row')
    strictLabel.append(strict, '遇到首个错误时停止编译')
    const updateMode = () => {
      strictLabel.hidden = (engine.value === 'auto' ? list[0] : engine.value) === 'tectonic'
    }
    updateMode()
    engine.onchange = () => {
      chosen = engine.value
      set(id + '.engine', chosen)
      updateMode()
    }
    const check = el('input')
    check.type = 'checkbox'
    check.checked = auto
    check.onchange = () =>
      run(async () => {
        pop.remove()
        auto = check.checked && !!list.length && (await permission())
        if (auto) schedule()
        else if (!list.length) install()
      })
    const autoLabel = el('label', 'ww-row')
    autoLabel.append(check, '本次打开期间自动编译')
    pop.append(
      label('当前项目编译器', engine),
      autoLabel,
      strictLabel,
      button(
        '编译日志',
        ScrollText,
        () => {
          pop.remove()
          return showLog()
        },
        true,
      ),
      tinyTeX(),
      link('下载 MiKTeX ↗', url),
    )
  }
  return {
    toolbar,
    log,
    openLog: showLog,
    build,
    lock,
    engine: () => chosen === 'auto' ? undefined : chosen,
    latest: async () => {
      const data = await buildInfo(id, ac.signal)
      if (!busy && !ac.signal.aborted) await present(data)
    },
    schedule,
    busy: () => busy,
    destroy() {
      clearTimeout(timer)
      ac.abort()
    },
  }
}
