import { PackageOpen, ShieldAlert } from 'lucide'
import { reviewButton, skillRisk } from '../../shared/skill-review'
import { button, dialog, div, el, field, icon } from './ui'
import './write.css'
import { skillRights } from '../../shared/skill-rights'
import './skills.css'

export type Skill = {
  path: string
  name: string
  version: string
  text: string
  files: string[]
  instructionBytes?: number
  origin: string
  branch: string
  license?: string
  warnings?: string[]
  commit?: string
}

export const libraryPath = '/skills'

export function riskNotice() {
  return div('ww-skill-risk', icon(ShieldAlert, 15), el('small', '', skillRisk))
}

export type ReadFile = (file: string) => Promise<{ text?: string; binary?: boolean }>

export function inspect(s: Skill, read?: ReadFile) {
  const { body, foot, close, d } = dialog(s.name)
  if (read) {
    body.append(riskNotice())
    foot.append(reviewButton(s, d, read))
  }
  body.append(skillRights(s.license, s.origin, s.commit))
  if (s.warnings?.length) body.append(el('p', 'ww-skill-risk', s.warnings.join(' · ')))
  body.append(el('small', '', [s.origin, s.branch, s.path, s.version.slice(0, 8)].filter(Boolean).join(' · ')), el('pre', '', s.text))
  const details = el('details')
  details.append(el('summary', '', s.files.length + ' 个文件'), el('pre', '', s.files.join('\n')))
  body.append(details)
  foot.append(button('关闭', undefined, close))
}

export function skillInfo(s: Skill, showVersion = true) {
  const origin = s.origin.replace('https://github.com/', '')
  const detail = el('small', '', [origin, s.branch, showVersion && s.version.slice(0, 8)].filter(Boolean).join(' · '))
  detail.title = s.origin + ' · ' + s.path
  return div('ww-grow', el('strong', '', s.name), detail)
}

export function noSkills(hint: string) {
  return div('ww-skill-empty', icon(PackageOpen, 30), el('strong', '', '技能库还没有技能'), el('small', '', hint))
}

export function skillSearch(list: HTMLElement) {
  const search = field('搜索技能')
  search.type = 'search'
  const empty = el('small', '', '没有匹配的技能')
  empty.hidden = true
  list.append(search, empty)
  search.oninput = () => {
    const q = search.value.trim().toLowerCase()
    let found = false
    for (const row of list.querySelectorAll<HTMLElement>('.ww-row')) {
      row.hidden = !row.textContent?.toLowerCase().includes(q)
      if (!row.hidden) found = true
    }
    empty.hidden = found
  }
}
