import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { regularFile, vaultFolder } from './automation-files.mjs'

const marker = '<!-- YY:Read引用 -->'
const stem = name => name.slice(0, -3)

// Only these paths may be issued to the native Bot or read back. In particular,
// a link found in a generated note is never a file access instruction.
export async function paperFiles(data, paper, savedName) {
  const folder = await vaultFolder(data, '论文')
  const citations = await vaultFolder(data, '引用')
  const suffix = ' · ' + paper.paperId.slice(0, 12) + '.md'
  const base = (paper.title?.trim() || paper.name.replace(/\.pdf$/i, ''))
    .replace(/[<>:"/\\|?*#\[\]\x00-\x1f]/g, '-').replace(/^[.\s]+/, '')
    .slice(0, 64).toWellFormed().trimEnd()
  let name = savedName || (base || '论文') + suffix
  // A title may have changed in Read since the original summary was saved.
  if (paper.citationsOnly && !savedName) {
    const matches = (await readdir(folder)).filter(entry => entry.endsWith(suffix))
    if (matches.length !== 1) throw Error('paper-missing')
    name = matches[0]
  }
  if (/[<>:"/\\|?*#\[\]\x00-\x1f]/.test(name) || !name.endsWith(suffix)) throw Error('unsafe')
  const target = join(folder, name)
  const hasPaper = await regularFile(target)
  if (paper.citationsOnly && !hasPaper) throw Error('paper-missing')
  // Use one basename for the pair. Always include the directory in wikilinks
  // so Note can distinguish the summary and the evidence in both directions.
  const citation = join(citations, name)
  return { name, target, hasPaper, citation, hasCitation: await regularFile(citation),
    summaryLink: '论文/' + stem(name), citationLink: '引用/' + stem(name) }
}

export function evidenceInstructions(files, paperId) {
  return [
    '引用笔记：' + JSON.stringify(files.citation),
    '这篇论文的全部引用只写入上面这一份 Markdown 文件。禁止为论文创建子目录或为单条引用另建文件。',
    '通读全文，尽可能完整地提炼有证据、能用于写作的独立论点，覆盖研究背景、理论依据、方法创新、实验结果、对照与消融实验、局限及未来方向。按论文内容决定条数，不设数量上限。合并重复论点，不拆分凑数，不摘抄参考文献列表。没有可靠证据时停止并报告。',
    '文件开头只写一份 YAML，含 type: "引用"、read_id: "' + paperId + '"、title（论文题名及“可引用证据”）、source（原论文题名）、author、year、doi、citekey、domain、tags、created、status: "待核实"。未知书目信息留空。',
    'YAML 后单独写一行 ' + marker + '。在首条引用之前写入以下指向论文笔记的链接：',
    '[[' + files.summaryLink + '|返回论文摘要]]',
    '每条引用按以下格式编写。二级标题只用于各条论点，序号从 01 连续递增（09、10、11……99、100、101……）。每条单独标注实际 PDF 页序和章节、图表或印刷页码。替换占位文字，不保留示例。',
    '## 01 · 论点短标题',
    '定位：PDF 第 N 页，章节或图表',
    '### 可引用表述\n用中文准确转述一个可用于论文写作的具体论点，不能把转述冒充作者原话。',
    '### 原文依据\n给出可核对的简短原文引文或明确标为转述的图表证据。写清实验条件、指标、单位、数据和比较对象。仅由作者转述的研究须标“转引待核”。',
    '### 适用范围\n说明该证据支持的判断及其边界，不扩大因果或显著性。',
  ].join('\n')
}

function checkLink(body, expected) {
  const matches = [...body.matchAll(/\[\[([^\[\]|\n]+)(?:\|[^\[\]\n]+)?\]\]/g)]
  if (matches.length !== 1 || matches[0][1].trim() !== expected) throw Error('citation-incomplete')
}

function verifyClaim(entry, index, pages) {
  const [heading, ...sections] = entry.split(/^###[ \t]+/m)
  const number = /^(\d+)[ \t]*[·.、][ \t]*\S/.exec(heading)?.[1]
  if (number !== String(index).padStart(2, '0')) throw Error('citation-incomplete')

  const page = Number(/^定位[：:][ \t]*PDF[ \t]*第[ \t]*(\d+)[ \t]*页/im.exec(heading)?.[1])
  if (!Number.isSafeInteger(page) || page < 1 || (pages && page > pages))
    throw Error('citation-invalid')
  const names = ['可引用表述', '原文依据', '适用范围']
  if (sections.length !== names.length) throw Error('citation-invalid')
  const [claim] = sections.map((part, i) => {
    const line = part.indexOf('\n')
    const text = part.slice(line + 1).replace(/\[\[[^\]\n]+\]\]/g, '').trim()
    if (line < 1 || part.slice(0, line).trim() !== names[i] || !text) throw Error('citation-invalid')
    return text
  })
  return claim.normalize('NFKC').replace(/\s+/g, '')
}

// Only count complete, distinct entries in the one file for this paper.
// The model's reported count and the highest heading number are not evidence.
export function verifyEvidence(files, paper, note, evidence, requireLink) {
  if (requireLink) {
    const section = note.content.replaceAll('\r\n', '\n').split(/^##[ \t]+/m)
      .find(part => /^可引用证据[ \t]*\n/.test(part))
    checkLink(section ?? '', files.citationLink)
  }
  const { content, frontmatter: meta } = evidence
  if (meta?.type !== '引用' || meta.read_id !== paper.paperId || meta.status !== '待核实' ||
      !meta.title?.trim?.() || !meta.source?.trim?.()) throw Error('citation-invalid')
  const lines = content?.split(/\r?\n/) ?? []
  const start = lines.findIndex(line => line.trim() === marker)
  if (start < 0) throw Error('citation-invalid')
  const [intro, ...entries] = lines.slice(start + 1).join('\n').split(/^##[ \t]+/m)
  checkLink(intro, files.summaryLink)
  if (!entries.length) throw Error('citation-incomplete')
  const claims = new Set()
  for (const entry of entries) {
    const claim = verifyClaim(entry, claims.size + 1, paper.pages)
    if (claims.has(claim)) throw Error('citation-invalid')
    claims.add(claim)
  }
  return claims.size
}
