import './skill-rights.css'

export type SkillLicense = {
  license?: string
  licensePath?: string
  licenseStatus?: string
}

const conditions: Record<string, string> = {
  MIT: '可商用、修改和再分发。保留版权和许可全文。',
  'MIT-0': '可商用、修改和再分发。MIT-0 本身不要求保留署名或许可声明。',
  ISC: '可商用、修改和再分发。保留版权和许可声明。',
  'Apache-2.0': '可商用、修改和再分发。附许可全文和适用的 NOTICE，保留声明并标明修改。',
  'BSD-2-Clause': '可商用、修改和再分发。保留版权、条件和免责声明。',
  'BSD-3-Clause': '可商用、修改和再分发。保留版权、条件和免责声明，未经许可不得借作者名义背书。',
  'GPL-2.0': '可商用和修改。分发受许可约束的作品时，须按 GPL 条款提供相应源码和许可。',
  'GPL-3.0': '可商用和修改。分发受许可约束的作品时，须按 GPL 条款提供相应源码和许可。',
  'AGPL-3.0': '可商用和修改。再分发需遵守源码及许可义务，提供修改版网络服务时也须向远程交互用户提供相应源码。',
  'MPL-2.0': '可商用和修改。分发时须按 MPL 条款提供受许可约束文件的源码并保留声明。',
  'CC0-1.0': '可商用、修改和再分发。仍需确认第三方权利和商标限制。',
}

type Terms = { id: string; label: string; text: string; url?: string; review?: boolean }

function ccTerms(id:string): Terms | undefined {
  const match = /^CC-(BY(?:-NC)?(?:-SA|-ND)?)-(2\.0|2\.5|3\.0|4\.0)$/.exec(id)
  if (!match) return
  const [,kind,version] = match
  const nc = kind.includes('-NC'), nd = kind.includes('-ND'), sa = kind.includes('-SA')
  const label = [nc && '仅限非商用', nd && '不得分享改编版', sa && '相同方式共享'].filter(Boolean).join(' · ')
  const use = nc
    ? '可用于非商业性的个人科研。不得以获取商业利益或金钱报酬为主要目的使用，商用需另获授权。'
    : '可用于个人科研和商业用途。'
  const share = nd
    ? (version === '4.0' ? '可自行改编，但不得分享改编版。' : '仅可分享未改编的版本，改编前请核对原文。')
    : sa ? '可改编并分享。分享改编版须使用相同或许可允许的兼容条款。' : '可修改并分享改编版。'
  return {id,label,text:use+share+'分享时须署名、保留来源与许可链接，并注明改动。',
    url:'https://creativecommons.org/licenses/'+kind.toLowerCase()+'/'+version+
      (version==='4.0' ? '/legalcode.zh-hans' : '/legalcode')}
}

function licenseTerms({license,licensePath,licenseStatus}: SkillLicense): Terms {
  const raw = typeof license === 'string' ? license.trim() : ''
  const value = /^(?:NONE|NOASSERTION|OTHER|UNKNOWN|N\/A)$/i.test(raw) ? '' : raw
  // Older catalogs also used forms like "CC BY-NC 4.0". Normalize only whole
  // matches. A compound license must never inherit one component's permissions.
  const alias = value.toUpperCase().replace(/[\s_]+/g,'-')
  const cc = ccTerms(alias)
  const id = cc || alias==='MIT-0' ? alias : value
  const key = id.replace(/-(only|or-later)$/, '')
  const standard = Object.hasOwn(conditions,key) && (key === id || /^(?:A?GPL)-/.test(key))
  const url = cc?.url || (standard ? 'https://spdx.org/licenses/'+id+'.html' : undefined)
  // Older catalog responses only carried an SPDX id. Explicit review/unknown
  // always overrides that hint, including when GitHub reports a single id.
  if (!licenseStatus || licenseStatus === 'identified') {
    if (cc) return cc
    if (id === 'PolyForm-Noncommercial-1.0.0') return {id,label:'限非商业用途',
      text:'请先核对许可中对非商业用途的定义及再分发条件。',url:'https://spdx.org/licenses/PolyForm-Noncommercial-1.0.0.html'}
    if (standard) return {id, label:/^(?:A?GPL|MPL)-/.test(key) ? '有源码义务' : '', text:conditions[key],url}
  }
  const combined = /(?:^|\s)(AND|OR|WITH)(?:\s|$)/i.test(id)
  if (licenseStatus === 'identified' && /^[A-Za-z0-9.+-]{1,64}$/.test(id) && !id.startsWith('LicenseRef-')) {
    return {id,label:'查看条款',review:true,url:'https://spdx.org/licenses/'+id+'.html',
      text:'已识别许可标识。请查阅原文，确认个人科研、商用、修改和分享的适用条件。'}
  }
  const label = combined ? '组合许可待核对' : licensePath ? '许可文件待核对'
    : licenseStatus === 'review' && id ? '仓库声明待核实' : '许可待核对'
  const text = combined ? '涉及多项许可或例外，请逐项核对适用范围。'
    : licensePath ? '已发现许可文件，条款可能有冲突或无法自动解读。'
    : id ? '尚未核实该许可对当前版本的适用条件。' : '暂未识别许可，不能据此判断作者是否授权。'
  const hint = combined && /CC[-_ ]BY[-_ ]NC\b/i.test(id) ? '含非商用条款' : cc?.label
  return {id,label:[hint,label].filter(Boolean).join(' · '), review:true, url,
    text:text+'个人科研、商用、修改或分享前，请核对原文，必要时向权利人申请授权。'}
}

function external(label:string, url:string) {
  const a = document.createElement('a')
  a.href = url
  a.textContent = label
  a.target = '_blank'
  a.rel = 'noopener noreferrer'
  return a
}

export function skillRights(item:SkillLicense & {origin?:string; commit?:string}, origin = item.origin || '') {
  const details = document.createElement('details')
  details.className = 'yy-skill-rights'
  const summary = document.createElement('summary')
  const {id,label,text,url,review} = licenseTerms(item)
  summary.textContent = [id,label || '使用条件'].filter(Boolean).join(' · ')
  if (label) details.dataset.level = review ? 'review' : 'restricted'
  const info = document.createElement('div')
  info.textContent = text + ' 子目录和素材可能另有条款，以原文为准。'
  details.append(summary,info)
  if (url) details.append(external('许可原文',url))
  const repo = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)(?:\/|$)/i.exec(origin)?.[1]
  if (repo && !repo.endsWith('/..') && !repo.endsWith('/.')) {
    const target = 'https://github.com/' + repo
    const commit = item.commit && /^[a-f0-9]{40}$/i.test(item.commit) ? item.commit : ''
    const path = typeof item.licensePath === 'string' && item.licensePath.split('/')
    if (path && path.every(p=>p && p!=='.' && p!=='..' && !/[\\\u0000-\u001f\p{Surrogate}]/u.test(p))) {
      const link = external(commit ? '查看许可文件' : '查看当前许可文件',
        target+'/blob/'+(commit || 'HEAD')+'/'+path.map(encodeURIComponent).join('/'))
      link.title = item.licensePath!
      details.append(link)
    }
    details.append(external('查看来源', target + (commit ? '/tree/' + commit : '')))
    details.append(external('申请移除索引', 'https://github.com/Ever-ww/Yuan_Ye_Research_Skills/issues/new?title=' +
      encodeURIComponent('移除申请 ' + repo) + '&body=' + encodeURIComponent(target + '\n请说明受影响条目与权利依据，勿公开个人证件、密钥或保密材料。')))
  }
  return details
}
