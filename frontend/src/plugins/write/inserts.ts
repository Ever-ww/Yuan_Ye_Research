import { Minus, Plus } from 'lucide'
import { button, dialog, div, el, field, label, select } from './ui'

type Replace = (source: string) => void
function escape(value: string) {
  const special: Record<string, string> = {
    '\\': '\\textbackslash{}',
    '^': '\\textasciicircum{}',
    '~': '\\textasciitilde{}',
  }
  return value.replace(/[\\%&#_$^~{}]/g, (c) => special[c] ?? '\\' + c)
}

export function table(replace: Replace) {
  const { body, foot, close } = dialog('插入表格')
  const cells = [
    ['Method', 'Accuracy', 'Time'],
    ['', '', ''],
    ['', '', ''],
  ]
  const grid = div('ww-table'),
    preview = el('pre')
  const title = field('表格标题（可选）')
  const align = select('对齐方式', [
    ['c', '居中'],
    ['l', '左对齐'],
    ['r', '右对齐'],
  ])
  function refresh() {
    const row = (values: string[]) => values.map(escape).join(' & ') + ' \\\\'
    preview.textContent = [
      '\\begin{table}[htbp]',
      '  \\centering',
      ...(title.value ? ['  \\caption{' + escape(title.value) + '}'] : []),
      '  \\begin{tabular}{' + align.value.repeat(cells[0].length) + '}',
      '    \\hline',
      ...cells.map((values, i) => '    ' + row(values) + (i === 0 ? '\n    \\hline' : '')),
      '    \\hline',
      '  \\end{tabular}',
      '\\end{table}',
    ].join('\n')
  }
  function render() {
    grid.replaceChildren()
    grid.style.gridTemplateColumns = 'repeat(' + cells[0].length + ',minmax(82px,1fr))'
    cells.forEach((values, r) =>
      values.forEach((value, c) => {
        const input = field('第 ' + (r + 1) + ' 行第 ' + (c + 1) + ' 列', value)
        input.placeholder = ''
        input.oninput = () => {
          cells[r][c] = input.value
          refresh()
        }
        input.onpaste = (e) => {
          const raw = e.clipboardData?.getData('text/plain')
          if (!raw || !/[\t\n]/.test(raw)) return
          e.preventDefault()
          const lines = raw
            .trimEnd()
            .split(/\r?\n/)
            .slice(0, 100 - r)
            .map((l) => l.split('\t'))
          const cols = Math.min(20, Math.max(cells[0].length, c + Math.max(...lines.map((l) => l.length))))
          while (cells.length < r + lines.length) cells.push([])
          for (const row of cells) while (row.length < cols) row.push('')
          lines.forEach((line, i) => line.slice(0, cols - c).forEach((s, j) => (cells[r + i][c + j] = s)))
          render()
        }
        grid.append(input)
      }),
    )
    refresh()
  }
  title.oninput = align.onchange = refresh
  body.append(
    div(
      'ww-row wrap',
      button(
        '行',
        Plus,
        () => {
          if (cells.length < 100) cells.push(cells[0].map(() => ''))
          render()
        },
        true,
      ),
      button(
        '删除行',
        Minus,
        () => {
          if (cells.length > 2) cells.pop()
          render()
        },
        true,
      ),
      button(
        '列',
        Plus,
        () => {
          if (cells[0].length < 20) cells.forEach((r) => r.push(''))
          render()
        },
        true,
      ),
      button(
        '删除列',
        Minus,
        () => {
          if (cells[0].length > 1) cells.forEach((r) => r.pop())
          render()
        },
        true,
      ),
      align,
    ),
    grid,
    el('small', '', '首行用作表头。支持从电子表格粘贴多行数据。'),
    title,
    preview,
  )
  foot.append(
    button('取消', undefined, close),
    button(
      '插入表格',
      undefined,
      () => {
        replace('\n' + preview.textContent! + '\n')
        close()
      },
      false,
      'primary',
    ),
  )
  render()
}

export async function formula(selection: string, replace: Replace) {
  const { default: katex } = await import('katex')
  await import('katex/dist/katex.min.css')
  const { body, foot, close } = dialog('公式编辑器')
  const preview = div('ww-equation')
  const formula = el('textarea')
  formula.rows = 4
  formula.setAttribute('aria-label', 'LaTeX 公式')
  const raw = selection.trim()
  const match = /^(\$\$?|\\\[|\\\()([\s\S]+?)(\$\$?|\\\]|\\\))$/.exec(raw)
  const env = /^\\begin\{equation(\*?)\}([\s\S]*?)\\end\{equation\*?\}$/.exec(raw)
  formula.value = (env?.[2] ?? match?.[2] ?? raw).trim() || '\\frac{a}{b}'
  const style = select(
    '公式样式',
    [
      ['display', '独立公式'],
      ['inline', '行内公式'],
      ['number', '带编号公式'],
    ],
    env && !env[1] ? 'number' : match && ['$', '\\('].includes(match[1]) ? 'inline' : 'display',
  )
  const insert = button(
    selection ? '替换选区' : '插入公式',
    undefined,
    () => {
      const text = formula.value.trim()
      replace(
        style.value === 'inline'
          ? '$' + text + '$'
          : style.value === 'number'
            ? '\\begin{equation}\n' + text + '\n\\end{equation}'
            : '\\[\n' + text + '\n\\]',
      )
      close()
    },
    false,
    'primary',
  )
  function render() {
    try {
      katex.render(formula.value, preview, {
        displayMode: style.value !== 'inline',
        throwOnError: true,
        trust: false,
        maxExpand: 400,
        maxSize: 25,
      })
      insert.disabled = !formula.value.trim()
    } catch (e) {
      preview.textContent = (e as Error).message
      insert.disabled = true
    }
  }
  const symbols: Record<string, string> = {
    分式: '\\frac{}{}',
    根号: '\\sqrt{}',
    求和: '\\sum_{i=1}^{n} ',
    积分: '\\int_{a}^{b} ',
    矩阵: '\\begin{pmatrix}a&b\\\\c&d\\end{pmatrix}',
    α: '\\alpha ',
    β: '\\beta ',
    σ: '\\sigma ',
    '∞': '\\infty ',
    '×': '\\times ',
    '≤': '\\leq ',
  }
  body.append(
    div(
      'ww-row wrap',
      ...Object.entries(symbols).map(([name, tex]) =>
        button(name, undefined, () => {
          const start = formula.selectionStart
          formula.setRangeText(tex, start, formula.selectionEnd, 'end')
          if (tex.includes('{}')) formula.selectionStart = formula.selectionEnd = start + tex.indexOf('{}') + 1
          formula.focus()
          render()
        }),
      ),
    ),
    label('LaTeX 公式', formula),
    style,
    preview,
  )
  foot.append(button('取消', undefined, close), insert)
  formula.oninput = style.onchange = render
  render()
  formula.focus()
}
