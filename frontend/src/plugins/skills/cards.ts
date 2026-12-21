import { ChartColumn, ChartLine, BookOpen, FileText, BookOpenCheck, Network, Feather, ArrowDownToLine,
  GitBranch, Star, ArrowUpRight, type IconNode } from 'lucide'
import { type Skill, formatRepoCount, hasCollection, packageTitle, repoLink } from './api'
import { box, btn, el, icon, link } from './ui'
import { skillRights } from '../../shared/skill-rights'

const kinds: [RegExp,IconNode,string][] = [
  [/tikz|pgfplots/i,ChartLine,'blue'],[/ieee|LaTeX 排版/i,FileText,'red'],
  [/^ml|机器学习|深度学习/i,Network,'violet'],[/数据|绘图|统计/,ChartColumn,'orange'],
  [/论文写作|论文修订/,Feather,'teal'],[/评审/,BookOpenCheck,'teal'],
]
export function emblem(item:Skill) {
  const [,shape,color] = kinds.find(([re])=>re.test(packageTitle(item)+' '+(item.categories?.join(' ') || item.category))) ?? [null,BookOpen,'blue']
  return box('sk-emblem '+color,icon(shape,29))
}
export function repoAnchor(repo:string) {
  const a = link('',repoLink(repo))
  a.className = 'sk-repo'
  a.title = repo
  a.append(icon(GitBranch,14),el('span','',repo),icon(ArrowUpRight,13))
  return a
}
export function risk(s:Skill) {
  return [s.archived && '仓库已归档', s.stale && '超过一年未更新'].filter(Boolean).join(' · ')
}
function selectionSummary(s:Skill) {
  if (s.scope!=='research') return ''
  if (s.skillCount===1) return (s.description && s.description!==s.repoDescription)
    ? s.description : '仅收录此技能及其配套文件。'
  const names = [...new Set((s.paths || []).map(path=>path.split('/').at(-2)).filter(Boolean))]
  const examples = names.slice(0,3).join('、')
  return examples ? '仅收录 '+examples+(names.length>3 ? ' 等科研技能。' : '。') : '仅下载技能清单中的科研技能。'
}
export function card(s:Skill, installed:number, read:()=>void, download:()=>void, tags:string[], first:boolean, changed:boolean) {
  const title = btn(packageTitle(s),read,undefined,'sk-name')
  title.title = packageTitle(s)
  const name = box('sk-row',title)
  if (first) name.append(el('span','sk-badge','首选'))
  const group = hasCollection(s)
  const desc = selectionSummary(s) || s.repoDescription || (!group && s.description) ||
    (s.categories?.length ? '包含'+s.categories.join('、')+'等技能。' : '请查看 README 了解技能用途和安装条件。')
  const head = box('sk-row sk-card-head',emblem(s),box('sk-grow',name,repoAnchor(s.repo)))
  const text = el('p','sk-summary',desc)
  text.title = desc
  const label = group ? '选择下载' : changed ? '检查更新' : installed ? '已下载' : '下载'
  const action = btn(label,download,!group && installed ? undefined : ArrowDownToLine,first?'primary':'')
  const star = box('sk-row sk-rating',icon(Star,15),formatRepoCount(s.stars))
  star.title = 'GitHub 仓库 Star 数'
  const count = el('span','sk-category',s.seed ? '待同步目录' : s.skillCount ? s.skillCount+' 项技能' : s.category)
  count.title = s.categories?.join('、') || s.category
  const foot = box('sk-row sk-card-foot',star,count,
    box('sk-fill'),btn('README',read,undefined,'plain blue'),action)
  const content = box('sk-card' + (first?' is-best':''),head,text)
  if (group && installed) name.append(el('span','sk-badge','已下载 '+installed))
  if (tags.length) {
    const member = [s.name,s.path,s.category,s.description!==desc ? s.description : ''].join(' ').toLowerCase()
    const repo = [s.repo,desc,...s.topics].join(' ').toLowerCase()
    const words = s.matchedTerms?.length ? s.matchedTerms.slice(0,4) :
      tags.filter(t=>member.includes(t.toLowerCase()) || repo.includes(t.toLowerCase()))
    const found = group && !words.some(t=>t.toLowerCase()===s.name.toLowerCase()) &&
      words.some(t=>member.includes(t.toLowerCase()) && !repo.includes(t.toLowerCase()))
    if (words.length) content.append(el('small','sk-match','匹配 · '+words.join('、')+(found ? ' · '+s.name : '')))
  }
  if (risk(s)) content.append(el('small','sk-warning',risk(s)))
  content.append(skillRights(s,repoLink(s.repo)),foot)
  content.onclick = event => {
    if (!(event.target as Element).closest('button,a,details') && !window.getSelection()?.toString()) read()
  }
  return content
}
