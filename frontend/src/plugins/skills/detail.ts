import { ArrowDownToLine, ArrowLeft, Copy, FileText, BookOpen, FolderTree } from 'lucide'
import { answerContent } from '../../shared/answer-markdown'
import { api, type Detail, type Skill, formatRepoCount, hasCollection, localTime, packageTitle, repoLink } from './api'
import { emblem, repoAnchor, risk } from './cards'
import { memberList } from './collection'
import { importer } from './importer'
import { previewSkill } from './preview'
import { translations } from './translation'
import { box, btn, el, errorLabel, link, notify, tokenHint } from './ui'
import { skillRights } from '../../shared/skill-rights'
import './reader.css'

function resource(target:string, item:Detail, image=false) {
  if (/^[\\/]{2}|[\u0000-\u001f\\]/.test(target)) return
  const repo = repoLink(item.repo)
  const ref = encodeURIComponent(item.commit || item.branch)
  const prefix = image ? 'https://raw.githubusercontent.com/'+item.repo+'/'+ref+'/' : repo+'/blob/'+ref+'/'
  const file = item.readmePath.split('/').map(encodeURIComponent).join('/')
  try {
    const url = new URL(target,prefix+file)
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return
    if (!target.startsWith('https://') && !url.href.startsWith(prefix)) return
    return url
  } catch { return }
}

export function renderMarkdown(item:Detail) {
  const content = el('article','sk-md')
  const toc = el('nav','sk-toc')
  toc.setAttribute('aria-label','README 目录')
  toc.append(el('strong','','目录'))
  const anchors = new Map<string,HTMLElement>()
  const body = answerContent(item.readme,(target,label)=>{
    if (target.startsWith('#')) {
      const action = btn(label,()=>anchors.get(decodeURIComponent(target.slice(1)))?.scrollIntoView(),undefined,'plain blue')
      return action
    }
    const url = resource(target,item)
    if (url) return link(label,url.href)
  },(target,alt)=>{
    const url = resource(target,item,true)
    if (!url) return
    const image = el('img')
    image.referrerPolicy = 'no-referrer'
    image.loading = 'lazy'
    image.alt = alt
    // Only fetch public GitHub images. Other hosts stay external links, not tracking pixels.
    if (!['raw.githubusercontent.com','github.com','user-images.githubusercontent.com','private-user-images.githubusercontent.com'].includes(url.hostname)) {
      return link('外部图片 · '+(alt||url.host),url.href)
    }
    image.src = url.href
    image.onerror = ()=>image.replaceWith(link(alt||'查看原图',url.href))
    return image
  })
  content.append(body)
  for (const heading of content.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')) {
    const label = heading.textContent?.trim() || ''
    if (!label) continue
    const slug = label.toLowerCase().replace(/[^\p{L}\p{N}_\s-]/gu,'').replace(/\s/g,'-')
    anchors.set(slug,heading)
    if (['H1','H2','H3'].includes(heading.tagName)) {
      const button = btn(label,()=>heading.scrollIntoView({block:'start'}),undefined,'plain '+heading.tagName)
      toc.append(button)
    }
  }
  toc.hidden = toc.children.length===1
  for (const pre of content.querySelectorAll('pre')) {
    const code = pre.querySelector('code')
    if (!code) continue
    const source = code.textContent || ''
    pre.prepend(btn('复制代码',async()=>{
      await navigator.clipboard.writeText(source)
      notify(pre,'已复制代码')
    },Copy,'plain',true))
    if (source.length > 80000) continue
    const parts = source.split(/(#[^\n]*|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|\b(?:def|return|class|function|import|from|async|await|print|export|const|if|for|in|pip|git|npm|true|false|[0-9]+)\b)/g)
    code.replaceChildren(...parts.map((s,i)=>i%2 ? el('span',/^#|^\/\//.test(s)?'sk-comment':/^['"]/.test(s)?'sk-string':'sk-key',s) : s))
  }
  return {content,toc}
}

export function packageHeader(info:Skill) {
  const meta = [info.scope==='research' && '仅下载已收录的科研技能', info.stars!=null ? '☆ '+formatRepoCount(info.stars) : '',
    info.forks!=null ? formatRepoCount(info.forks)+' Fork':'', info.updatedAt && info.updatedAt.slice(0,10)+' 更新',
    info.commit?.slice(0,10)].filter(Boolean).join(' · ')
  return box('sk-row sk-detail-head',emblem(info),box('sk-grow',el('h2','',packageTitle(info)),repoAnchor(info.repo),
    skillRights(info,repoLink(info.repo))),
    el('small','sk-muted',meta))
}

export function openDetail(root:HTMLElement, item:Skill, back:()=>void, changed:()=>void) {
  const life = new AbortController(), {signal} = life
  const endpoint = 'catalog/'+encodeURIComponent(item.id)
  const go = btn('科研 Skill 广场',back,ArrowLeft,'plain')
  go.dataset.guide = 'skills-back'
  const actions = box('sk-row sk-downloads')
  const head = box('sk-row sk-top',go,el('span','sk-muted','/'),el('strong','sk-crumb',packageTitle(item)),box('sk-fill'),actions)
  const single = (skill:Skill) => importer(root,changed,{skill})
  const stage = box('sk-detail')
  const warning = box('sk-warning')
  const readme = btn('README.md',()=>tab(true),BookOpen,'plain')
  const source = box('sk-row')
  const controls = box('')
  const line = box('sk-row sk-doc-tools',readme,source,box('sk-fill'),controls)
  line.dataset.guide = 'skills-docs'
  controls.dataset.guide = 'skills-translate'
  source.dataset.guide = 'skills-members'
  actions.dataset.guide = 'skills-download'
  const reader = box('')
  const files = box('')
  let shown = item, reading = true, manifest:Detail['skills']
  let ready:Detail|undefined, count:HTMLButtonElement|undefined
  function showCount(size:number) {
    count?.remove()
    count = btn(size+' 个文件',()=>tab(false),FolderTree,'plain')
    source.append(count)
  }
  function configure(skill:Skill) {
    shown = skill
    if (hasCollection(skill)) {
      actions.replaceChildren(
        btn('选择下载',()=>importer(root,changed,{skill,group:true})),
        btn(skill.scope==='research' ? '下载全部 '+skill.skillCount+' 项' : '下载全部',
          ()=>importer(root,changed,{skill,group:true,all:true}),ArrowDownToLine,'primary'))
      source.replaceChildren(btn(skill.seed ? '技能清单' : '技能清单 · '+skill.skillCount,
        ()=>tab(false),FolderTree,'plain'))
    } else {
      actions.replaceChildren(btn('下载 Skill',()=>single(skill),ArrowDownToLine,'primary'))
      source.replaceChildren(btn('SKILL.md',()=>tab(false),FileText,'plain'))
      if (count) source.append(count)
    }
    source.querySelector('button')!.dataset.guide = 'skills-open-members'
    actions.querySelector('button')!.dataset.guide = 'skills-pick-download'
    if (stage.firstElementChild) stage.firstElementChild.replaceWith(packageHeader(skill))
    else stage.append(packageHeader(skill),warning,line,reader,files)
  }
  // The GitHub request for README may be slow or rate limited. In that case
  // the user can still search the local manifest without waiting for it.
  async function list() {
    files.replaceChildren(box('sk-empty','正在读取技能清单…'))
    try {
      const indexed = manifest ? {skills:manifest,commit:shown.commit} :
        await api<Pick<Detail,'skills'|'commit'>>(endpoint+'/members',undefined,signal)
      if (signal.aborted || !hasCollection(shown)) return
      if (shown.commit && indexed.commit !== shown.commit) throw Error('目录版本已更新，请返回广场重新打开技能包。')
      files.replaceChildren(memberList(shown,indexed.skills || [],signal,single))
    } catch (e) {
      if (!signal.aborted) files.replaceChildren(box('sk-empty',errorLabel(e),btn('重试',list)))
    }
  }
  function tab(toRead:boolean) {
    reading = toRead
    readme.setAttribute('aria-pressed',String(reading))
    source.firstElementChild?.setAttribute('aria-pressed',String(!reading))
    files.hidden = reading
    controls.hidden = reader.hidden = !reading
    if (!reading && !files.childElementCount) {
      if (hasCollection(shown)) void list()
      else void previewSkill(files,shown,signal,ready,showCount)
    }
  }
  async function load() {
    readme.disabled = false
    warning.replaceChildren()
    reader.replaceChildren(box('sk-empty','正在读取 README…'))
    tab(true)
    try {
      const info = await api<Detail>(endpoint+'?grouped=true&preview=readme',undefined,signal)
      if (signal.aborted) return
      if (shown.commit && shown.commit !== info.commit) throw Error('目录版本已更新，请返回广场重新打开技能包。')
      const group = hasCollection(info)
      if (shown.seed || hasCollection(shown)!==group) files.replaceChildren()
      configure(info)
      manifest = info.skills
      // Older services also return the skill here. Never replace a preview
      // or a selection the user already opened while waiting for the README.
      if (!group && !info.skillDeferred && !files.childElementCount) {
        ready = info
        if (!info.filesDeferred) showCount(info.files.length)
      }
      readme.disabled = !info.readme
      if (info.readme) {
        const {content,toc} = renderMarkdown(info)
        reader.replaceChildren(box('sk-reader',content,toc))
        controls.replaceChildren(translations(content,signal))
      }
      const notices = [risk(info),info.packageError,info.readmeError,info.retryAt && '可重试时间 '+localTime(info.retryAt),
        !info.readme && (group ? '未获取到 README，当前展示技能清单。' : '未获取到 README，当前展示原始技能文件。')].filter(Boolean)
      if (notices.length) warning.append(el('p','',notices.join(' · ')))
      if (info.readmeError) {
        const retry = box('sk-row sk-retry',btn('重试 README',load,undefined,'plain blue'))
        if (info.tokenRequired) retry.prepend(tokenHint())
        warning.append(retry)
      }
      tab(reading && !!info.readme)
    } catch(e) {
      if (!signal.aborted) {
        reader.replaceChildren(box('sk-empty',errorLabel(e),repoAnchor(item.repo),btn('重试',load)))
      }
    }
  }
  configure(item)
  root.append(head,stage)
  go.focus()
  void load()
  return ()=>{life.abort(); head.remove();stage.remove()}
}
