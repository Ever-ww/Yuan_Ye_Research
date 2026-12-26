import { Languages, Pin, createElement } from 'lucide'
import type { Item } from './api'
import type { annotations, Anchor, Group } from './annotation-store'
import { createReader } from './reader'
import './sample-paper.css'

export type ReadSample = { data: Uint8Array; annotations: ReturnType<typeof annotations> }

// Original teaching material. Each English line is both selectable PDF text and
// a local translation key. The diagram is vector artwork, not a raster page.
const title = 'Sparse Attention for Long Sequences'
const lines = [
  [title, '面向长序列的稀疏注意力'],
  ['Abstract', '摘要'],
  ['Sparse attention reduces the cost of processing long sequences.', '稀疏注意力降低了处理长序列的成本。'],
  ['Each token attends to only a subset of the sequence.', '每个词元只关注序列中的一部分。'],
  ['Local windows capture nearby evidence with fewer comparisons.', '局部窗口以较少的比较次数捕获邻近信息。'],
  ['Global links connect distant sections of a document.', '全局连接将文档中相距较远的部分联系起来。'],
  ['1   Choosing a pattern', '1   选择注意力模式'],
  ['A local window connects each token to its nearest neighbors.', '局部窗口将每个词元与最近的邻居相连。'],
  ['This pattern is easy to visualize as a band along the diagonal.', '这一模式可直观地表示为沿对角线分布的带状区域。'],
  ['Dense attention', '稠密注意力'],
  ['Local attention', '局部注意力'],
  ['Figure 1. Colored cells indicate which token pairs interact.', '图 1　有色单元格表示发生交互的词元对。'],
  ['2   Reading the trade-off', '2   理解取舍'],
  ['A narrow window can miss useful information at a distance.', '窄窗口可能遗漏远距离的有用信息。'],
  ['The best pattern depends on the task and the available memory.', '最佳模式取决于具体任务和可用内存。'],
]

function samplePdf() {
  const draw: string[] = []
  const blue = '.13 .31 .76', ink = '.11 .15 .21', muted = '.36 .41 .49'
  function text(value: string, x: number, y: number, size = 14, font = 1, color = ink) {
    draw.push('BT ' + color + ' rg /F' + font + ' ' + size + ' Tf ' + x + ' ' + y + ' Td (' + value + ') Tj ET')
  }
  text('YY RESEARCH     /     READING SAMPLE', 66, 737, 10, 2, blue)
  draw.push('.78 .82 .88 RG 66 724 m 546 724 l S')
  text(lines[0][0], 66, 675, 26, 2)
  text(lines[1][0], 66, 629, 16, 2, blue)
  for (let i = 2; i <= 5; i++) text(lines[i][0], 66, 601 - (i - 2) * 21)
  text(lines[6][0], 66, 487, 16, 2)
  text(lines[7][0], 66, 460)
  text(lines[8][0], 66, 439)
  for (const column of [0, 1]) {
    const x = 127 + 236 * column
    for (let i = 0; i < 12; i++) for (let j = 0; j < 12; j++) {
      const fill = !column || Math.abs(i-j) < 2 ? blue : '.89 .92 .97'
      draw.push(fill + ' rg ' + (x + 10 * i) + ' ' + (400 - 10 * j) + ' 8 8 re f')
    }
    text(lines[9 + column][0], x + 15, 268, 11, 2)
  }
  text(lines[11][0], 130, 239, 12, 1, muted)
  text(lines[12][0], 66, 191, 16, 2)
  text(lines[13][0], 66, 163)
  text(lines[14][0], 66, 142)
  draw.push('.78 .82 .88 RG 66 78 m 546 78 l S')
  text('Illustrative example   /   YY-Research', 66, 55, 10, 1, muted)
  text('01', 530, 55, 10, 2, muted)
  const stream = draw.join('\n') + '\n'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream',
  ]
  // The stream is ASCII only, so character offsets are also byte offsets.
  let data = '%PDF-1.4\n'
  const offsets = ['0000000000 65535 f ']
  objects.forEach((object, index) => {
    offsets.push(String(data.length).padStart(10, '0') + ' 00000 n ')
    data += (index + 1) + ' 0 obj\n' + object + '\nendobj\n'
  })
  const xref = data.length
  data += 'xref\n0 ' + offsets.length + '\n' + offsets.join('\n') + '\ntrailer\n<< /Size ' +
    offsets.length + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n'
  return new TextEncoder().encode(data)
}

// Per-tab adapters use only in-memory records, even when a real Bot is online.
function sampleAnnotations(): ReadSample['annotations'] {
  const groups = new Map<string, Group>()
  function group(anchor: Anchor): Group {
    return groups.get(anchor.id) ?? { ...anchor, answers: [], highlighted: false, color: 'yellow' }
  }
  return {
    async load() { return [] },
    async highlight(anchor, highlighted, color) {
      const changed = { ...group(anchor), highlighted, color: color ?? group(anchor).color }
      groups.set(anchor.id, changed)
      return changed
    },
    async remove(id, answerId) {
      const existing = groups.get(id)
      if (!existing) return null
      const changed = { ...existing, answers: answerId ? existing.answers.filter(a => a.id !== answerId) : [] }
      groups.set(id, changed)
      return changed
    },
    async resetChat() { throw new Error('示例论文没有关联小释会话。') },
    async ask(anchor, question) {
      const existing = group(anchor)
      const answer = existing.answers.length
        ? '窗口越窄，需要比较的词元对越少，但更容易遗漏相距较远的线索。可以增加少量全局连接来补充上下文。'
        : '请对照图 1。左图每个词元都和所有词元比较，右图只保留相邻词元之间的比较。蓝色格子减少了，计算量也随之下降。'
      const entry = {id: crypto.randomUUID(), question, answer: '**预设回答**　' + answer, created:new Date().toISOString()}
      const changed = { ...existing, answers: [...existing.answers, entry] }
      groups.set(anchor.id, changed)
      return changed
    },
  }
}

export function mountSample(page: HTMLElement) {
  page.classList.add('read-example', 'translation-preview')
  const pdf = document.createElement('div')
  pdf.className = 'read-pdf'
  const aside = document.createElement('aside')
  aside.className = 'read-translation'
  aside.dataset.guide = 'read-translation'
  aside.setAttribute('aria-label', '示例译文')
  aside.innerHTML = '<header><strong>小译 · 示例</strong><button class="rt-pin" aria-pressed="false" disabled>固定译文</button></header>' +
    '<div class="rt-options"><small class="rt-note">预设译文和回答，不调用模型。关闭示例标签即清空练习。</small></div>' +
    '<div class="rt-sections"><section><div class="rt-line"><strong>译文</strong></div>' +
    '<div class="rt-scroll"><p class="rt-output" aria-live="polite"></p><div class="rt-message">试着选中摘要第一句，查看对应的示例译文。</div></div>' +
    '<div class="rt-size"><button aria-label="缩小译文字号">A−</button><span>18</span><button aria-label="放大译文字号">A+</button></div></section>' +
    '<hr><section><div class="rt-line"><strong>原文</strong></div><div class="rt-scroll"><p class="rt-input"></p></div></section></div>'
  page.append(pdf, aside)
  const [pin, down, up] = aside.querySelectorAll('button')
  aside.querySelector('strong')!.prepend(createElement(Languages,{width:18, height:18}))
  pin.prepend(createElement(Pin,{width:15, height:15}))
  const output = aside.querySelector<HTMLElement>('.rt-output')!
  output.dataset.guide = 'read-example-output'
  const source = aside.querySelector('.rt-input')!
  const message = aside.querySelector<HTMLElement>('.rt-message')!
  message.dataset.guide = 'read-example-message'
  const size = aside.querySelector('.rt-size span')!
  let pinned = false, latest = ''
  function update() {
    if (!latest || pinned) return
    const matched = lines.filter(([line]) => latest.includes(line))
    const partial = lines.find(([line]) => line.toLowerCase().includes(latest.toLowerCase()))
    output.textContent = matched.map(([, text]) => text).join('') || partial?.[1] || ''
    message.textContent = !output.textContent ? '本示例仅提供正文的预设译文，请选择完整的一句。' :
      !matched.length ? '显示所选内容所在行的示例译文。' : ''
    source.textContent = latest
    pin.disabled = !output.textContent
  }
  pin.onclick = () => {
    pinned = !pinned
    pin.setAttribute('aria-pressed', String(pinned))
    pin.lastChild!.textContent = pinned ? '取消固定' : '固定译文'
    update()
  }
  function resize(change: number) {
    const value = Math.max(12, Math.min(32, Number(size.textContent) + change))
    output.style.fontSize = value + 'px'
    size.textContent = String(value)
    down.disabled = value === 12
    up.disabled = value === 32
  }
  down.onclick = () => resize(-1)
  up.onclick = () => resize(1)
  const data = samplePdf()
  const paper: Item = {
    id:'yy-sample', kind:'pdf', title, name:'示例论文.pdf', size:data.length, pages:1, bookmarks:[],
    deleted:false, favorite:false, modified:'', recent:null, author:null, abstract:null, year:null, parentId:null,
  }
  const reader = createReader(pdf, paper, text => { latest = text; update() }, undefined, { data, annotations:sampleAnnotations() })
  return {
    ...reader,
    show(step: string, turn: AbortSignal) {
      if (pinned) pin.click()
      if (step === 'library') {
        latest = output.textContent = source.textContent = ''
        message.textContent = '试着选中摘要第一句，查看对应的示例译文。'
        pin.disabled = true
      }
      return reader.demonstrate(step, lines[2][0], '窗口越小，计算量越低，但会不会漏掉远处的关键信息？', turn)
    },
  }
}
