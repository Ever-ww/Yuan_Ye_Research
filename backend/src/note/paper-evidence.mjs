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
  if (paper.citationsOnly && paper.summaryOnly) throw Error('conflict')
  if (paper.summaryOnly && (!Number.isSafeInteger(paper.citationCount) || paper.citationCount < 1))
    throw Error('citation-missing')
  if (savedName && paper.noteName != null && savedName !== paper.noteName) throw Error('conflict')
  let name = savedName ?? paper.noteName
  // Read's title may have changed. A repair must keep the original pair's
  // basename, even when both notes are gone. Stop on ambiguous or moved files.
  if (paper.citationsOnly || paper.summaryOnly || paper.noteName != null) {
    for (const dir of [folder, citations]) {
      const matches = (await readdir(dir)).filter(entry => entry.endsWith(suffix))
      if (matches.length > 1 || (matches.length && name != null && name !== matches[0])) throw Error('conflict')
      name ??= matches[0]
    }
  }
  name ??= (base || '论文') + suffix
  if (typeof name !== 'string' || /^[.\s]|[<>:"/\\|?*#\[\]\x00-\x1f]/.test(name) ||
      !name.endsWith(suffix)) throw Error('unsafe')
  const target = join(folder, name)
  const hasPaper = await regularFile(target)
  if (paper.citationsOnly && !hasPaper) throw Error('paper-missing')
  // Use one basename for the pair. Always include the directory in wikilinks
  // so Note can distinguish the summary and the evidence in both directions.
  const citation = join(citations, name)
  const hasCitation = await regularFile(citation)
  if (paper.summaryOnly && !hasCitation) throw Error('citation-missing')
  return { name, target, hasPaper, citation, hasCitation,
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
    '### 英文原文\n> 逐字摘录标注页上一段连续的英文原句或短句。每行以 > 和空格开头，不加引号、说明、译文或省略号，保留原有拼写、大小写、标点、数值和单位。禁止改写、翻译、回译、跨页拼接或用图表转述代替原文。找不到英文原文时跳过该条，整篇没有时停止并报告。',
    '### 中文解读\n另用中文解释引文支持的论点，写清实验条件、指标、单位、数据和比较对象。仅由作者转述的研究须标“转引待核”。',
    '### 适用范围\n说明该证据支持的判断及其边界，不扩大因果或显著性。',
  ].join('\n')
}

function checkLink(body, expected) {
  const matches = [...body.matchAll(/\[\[([^\[\]|\n]+)(?:\|[^\[\]\n]+)?\]\]/g)]
  if (matches.length !== 1 || matches[0][1].trim() !== expected) throw Error('citation-incomplete')
}

function englishQuote(block, page) {
  const lines = block.split('\n')
  if (lines.some(line => !/^>[ \t]+\S/.test(line))) throw quoteError(page)
  const text = lines.map(line => line.slice(1).trim()).join('\n')
  // Reject translations and bare labels before checking the actual source page.
  if (text.length > 10000 ||
      /[\x00-\x08\x0b-\x1f\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text) ||
      (text.match(/\p{Script=Latin}+/gu)?.length ?? 0) < 2) throw quoteError(page)
  return { page, text }
}

function quoteError(page) {
  return Object.assign(Error('citation-quote'), { page })
}

function verifyClaim(entry, index, pages) {
  const [heading, ...sections] = entry.split(/^###[ \t]+/m)
  const number = /^(\d+)[ \t]*[·.、][ \t]*\S/.exec(heading)?.[1]
  if (number !== String(index).padStart(2, '0')) throw Error('citation-incomplete')

  const page = Number(/^定位[：:][ \t]*PDF[ \t]*第[ \t]*(\d+)[ \t]*页/im.exec(heading)?.[1])
  if (!Number.isSafeInteger(page) || page < 1 || (pages && page > pages))
    throw Error('citation-invalid')
  const names = ['英文原文', '中文解读', '适用范围']
  if (sections.length !== names.length) throw Error('citation-invalid')
  const [block, claim] = sections.map((part, i) => {
    const line = part.indexOf('\n')
    const text = part.slice(line + 1).trim()
    const valid = line > 0 && part.slice(0, line).trim() === names[i]
    if (i === 0 && (!valid || text.includes('[['))) throw quoteError(page)
    if (!valid || !text.replace(/\[\[[^\]\n]+\]\]/g, '').trim()) throw Error('citation-invalid')
    return text
  })
  if (!/\p{Script=Han}/u.test(claim)) throw Error('citation-invalid')
  return { claim: claim.normalize('NFKC').replace(/\s+/g, ''), quote: englishQuote(block, page) }
}

export function checkSummaryLink(files, note) {
  const section = note.content.replaceAll('\r\n', '\n').split(/^##[ \t]+/m)
    .find(part => /^可引用证据[ \t]*\n/.test(part))
  checkLink(section ?? '', files.citationLink)
}

// A summary-only repair may link to a previously verified note that the
// user has edited. Its structure and review status are not ours to change.
export function checkCitation({ content, frontmatter: meta }, paperId) {
  if (meta?.type !== '引用' || meta.read_id !== paperId ||
      !meta.title?.trim?.() || !meta.source?.trim?.()) throw Error('citation-invalid')
  const lines = content?.split(/\r?\n/) ?? []
  const start = lines.findIndex(line => line.trim() === marker)
  if (start < 0) throw Error('citation-invalid')
  const body = lines.slice(start + 1).join('\n')
  if (!body.replace(/\[\[[^\]\n]+\]\]/g, '').trim()) throw Error('citation-incomplete')
  return body
}

// Only count complete, distinct entries in the one file for this paper.
// The model's reported count and the highest heading number are not evidence.
export function verifyEvidence(files, paper, note, evidence, requireLink) {
  if (requireLink) checkSummaryLink(files, note)
  const body = checkCitation(evidence, paper.paperId)
  if (evidence.frontmatter.status !== '待核实') throw Error('citation-invalid')
  const [intro, ...entries] = body.split(/^##[ \t]+/m)
  checkLink(intro, files.summaryLink)
  if (!entries.length) throw Error('citation-incomplete')
  const claims = new Set(), quotes = new Map()
  for (const entry of entries) {
    const { claim, quote } = verifyClaim(entry, claims.size + 1, paper.pages)
    const key = quote.text.normalize('NFKC').replace(/\s+/g, ' ')
    if (claims.has(claim) || quotes.has(key)) throw Error('citation-invalid')
    claims.add(claim)
    quotes.set(key, quote)
  }
  return [...quotes.values()]
}
