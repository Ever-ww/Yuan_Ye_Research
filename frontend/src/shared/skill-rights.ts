import './skill-rights.css'

const conditions: Record<string, string> = {
  MIT: '可商用、修改和再分发。保留版权和许可全文。',
  ISC: '可商用、修改和再分发。保留版权和许可声明。',
  'Apache-2.0': '可商用、修改和再分发。附许可全文和适用的 NOTICE，保留声明并标明修改。',
  'BSD-2-Clause': '可商用、修改和再分发。保留版权、条件和免责声明。',
  'BSD-3-Clause': '可商用、修改和再分发。保留版权、条件和免责声明，未经许可不得借作者名义背书。',
  'GPL-3.0': '可商用和修改。分发受许可约束的作品时，须按 GPL 条款提供相应源码和许可。',
  'AGPL-3.0': '可商用和修改。再分发需遵守源码及许可义务，修改版通过网络服务时也须向交互用户提供相应源码。',
  'CC-BY-4.0': '可商用、改编和分享。注明作者、许可和改动，保留来源。',
  'CC-BY-SA-4.0': '可商用、改编和分享。保留署名、许可和改动说明，改编后按相同或兼容许可分享。',
  'CC0-1.0': '可商用、修改和再分发。仍需确认第三方权利和商标限制。',
}

function external(label:string, url:string) {
  const a = document.createElement('a')
  a.href = url
  a.textContent = label
  a.target = '_blank'
  a.rel = 'noopener noreferrer'
  return a
}

export function skillRights(license?:string, origin = '', commit = '') {
  const details = document.createElement('details')
  details.className = 'yy-skill-rights'
  const summary = document.createElement('summary')
  const id = license && !['NONE','NOASSERTION','OTHER'].includes(license) ? license : ''
  const key = id.replace(/-(only|or-later)$/, '')
  const text = Object.hasOwn(conditions,key) ? conditions[key] : '商用、修改或再分发前，请核对原文或向权利人取得许可。'
  summary.textContent = (id || '未识别许可') + ' · 使用条件'
  const info = document.createElement('div')
  info.textContent = text + ' 仓库标识仅供参考，子目录和素材可能另有条款。'
  details.append(summary,info)
  if (/^[A-Za-z0-9.+-]{1,64}$/.test(id) && Object.hasOwn(conditions,key)) {
    details.append(external('许可原文', 'https://spdx.org/licenses/' + id + '.html'))
  }
  const repo = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)(?:\/|$)/i.exec(origin)?.[1]
  if (repo && !repo.endsWith('/..') && !repo.endsWith('/.')) {
    const target = 'https://github.com/' + repo
    details.append(external('查看来源', target + (/^[a-f0-9]{40}$/.test(commit) ? '/tree/' + commit : '')))
    details.append(external('申请移除索引', 'https://github.com/Ever-ww/Yuan_Ye_Research_Skills/issues/new?title=' +
      encodeURIComponent('移除申请 ' + repo) + '&body=' + encodeURIComponent(target + '\n请说明受影响条目与权利依据，勿公开个人证件、密钥或保密材料。')))
  }
  return details
}
