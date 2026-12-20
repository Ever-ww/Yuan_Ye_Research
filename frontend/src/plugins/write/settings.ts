import { getCompilers } from './preview/client'
import { button, div, el, get, label, link, select, set, run } from './ui'
import './write.css'
import { skillManagerButton } from './skills'
import { writerSettings } from './writer-settings'

export const engines: [string, string][] = [
  ['pdflatex', 'pdfLaTeX'],
  ['xelatex', 'XeLaTeX'],
  ['lualatex', 'LuaLaTeX'],
  ['tectonic', 'Tectonic'],
]
export const tinyTeX = () => link('安装 TinyTeX ↗', 'https://github.com/rstudio/tinytex-releases#installation')
export const events = new EventTarget()
export function mount(host: HTMLElement) {
  const root = div('ww ww-settings')
  const mode = select(
    '新项目默认布局',
    [
      ['draft', '初稿模式'],
      ['refine', '微调模式'],
    ],
    get('mode', 'draft'),
  )
  mode.onchange = () => set('mode', mode.value)
  const engine = select('默认编译器', [['auto', '自动选择'], ...engines], get('engine', 'auto'))
  engine.onchange = () => set('engine', engine.value)
  const size = select(
    '源码字号',
    [12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 24].map((n) => [String(n), n + ' px']),
    String(get('size', 15)),
  )
  size.onchange = () => {
    set('size', Number(size.value))
    events.dispatchEvent(new Event('change'))
  }
  const detail = el('p')
  const ac = new AbortController()
  const check = async () => {
    detail.textContent = '正在检测本机编译环境…'
    const info = await getCompilers(ac.signal)
    detail.textContent = info.engines.length
      ? '已检测到 ' + info.engines.join('、') + '。'
      : '尚未检测到编译器。安装后请重新检测。'
  }
  root.append(
    div('ww-row wrap', el('strong', 'ww-grow', '本机技能库'), skillManagerButton('outline')),
    el('p', '', '从 GitHub 导入或上传本地技能。安装后，在每篇论文顶部的 Skills 中选择小编可以使用的技能。'),
    writerSettings(ac.signal),
    el('strong', '', '论文编辑'),
    label('新项目默认布局', mode),
    label('源码字号', size),
    label('默认编译器', engine),
    detail,
    div(
      'ww-row wrap',
      button('重新检测', undefined, check, false, 'outline'),
      tinyTeX(),
      link('下载 MiKTeX ↗', 'https://miktex.org/download'),
      link('TeX Live ↗', 'https://tug.org/texlive/'),
    ),
    el('p', '', '在项目的编译菜单中可单独选择引擎、查看日志及启用自动编译。仅编译你信任的模板。'),
  )
  host.append(root)
  run(check)
  return () => {
    ac.abort()
    root.remove()
  }
}
