import { Bot, ChevronLeft, ChevronRight, GitBranch, Import, Plus, Search, X } from 'lucide'
import { openPluginSettings, type PluginLifecycle } from '../contract'
import { api, categories, hasCollection, originOf, repoLink, sorts, terms, type Library, type Page, type Settings, type Skill } from './api'
import { box, btn, choice, el, errorLabel, icon, input, message } from './ui'
import { card, repoAnchor } from './cards'
import { localList } from './library'
import { importer } from './importer'
import { split } from './split'
import { syncControls } from './sync'
import { translations } from './translation'
import './style.css'

export function mount(host:HTMLElement, lifecycle:PluginLifecycle = {}) {
  const life = new AbortController(), {signal} = life
  let local = false, category = '', topic = '', page = 1, timer = 0, rev = 0
  let config:Settings, library:Library = {items:[],directory:''}
  let tags:string[] = [], repos:string[] = []
  const {pane,cleanup,toggle} = split(host,search)
  const sync = syncControls(signal,()=>void refresh(true,false))
  const discover = btn('发现',()=>switchPage(false),undefined,'sk-tab')
  const downloaded = btn('已下载',()=>switchPage(true),undefined,'sk-tab')
  const bot = btn('小技找技能',toggle,Bot,'primary sk-toggle')
  const top = box('sk-row sk-top',el('h1','','科研 Skill 广场'),discover,downloaded,box('sk-fill'),sync.status,bot)
  const query = input('搜索技能名称、用途或 GitHub 仓库','','search')
  query.maxLength = 512
  const sort = choice('排序',sorts)
  let browsingSort = '', searching = false
  const upload = btn('导入',()=>importer(pane,changed),Import)
  sync.status.dataset.guide = 'skills-index'
  sync.supplement.dataset.guide = 'skills-supplement'
  discover.dataset.guide = 'skills-discover'
  downloaded.dataset.guide = 'skills-downloaded'
  bot.dataset.guide = 'skills-assistant'
  query.dataset.guide = 'skills-search'
  upload.dataset.guide = 'skills-import'
  const filters = box('sk-row sk-filters')
  const sources = box('sk-row sk-sources')
  const results = box('sk-results')
  const expanded = new Set<string>()
  const section = box('sk-scroll')
  const warning = el('p','sk-error')
  const remote = btn('搜索 GitHub',()=>{
    const q = query.value.trim()
    const repo = q.replace(/^https:\/\/github\.com\//i,'').replace(/\/$/,'')
    if (repoLink(repo)) return importer(pane,changed,{repo})
    if (q.length > 150) throw Error('GitHub 搜索请使用不超过 150 个字符的关键词。')
    return sync.start({query:q})
  },GitBranch)
  const controls = box('sk-row sk-controls',box('sk-row sk-search',icon(Search,18),query),remote,sort,upload)
  section.append(controls,filters,sources,sync.info,warning,results)
  pane.append(top,section)
  const home = [top,section]
  let closeDetail:(()=>void)|undefined
  let listLife:AbortController|undefined
  function search(text:string, names:string[]=[]) {
    closeDetail?.()
    local = false
    topic = category = ''
    tags = terms(text)
    repos = [...new Set(names.filter(repoLink))].slice(0,24)
    query.value = tags.join(' ')
    if (searching && text) sort.value = 'relevance'
    update()
  }
  function switchPage(value:boolean) {
    local = value
    if (searching) sort.value = browsingSort
    searching = false
    query.value = category = topic = ''
    repos = []; tags = []
    page = 1
    section.scrollTop = 0
    void refresh()
  }
  function controlsState() {
    discover.setAttribute('aria-pressed',String(!local))
    downloaded.setAttribute('aria-pressed',String(local))
    filters.hidden = sources.hidden = sort.hidden = upload.hidden = local
    remote.hidden = local || !query.value.trim()
    if (local) return
    filters.replaceChildren()
    const main = ['','文献检索','论文写作','科研绘图','数据分析','同行评审']
    for (const c of main) {
      const b = btn(c || '全部',()=>{category=c;update()},undefined,'plain')
      b.setAttribute('aria-pressed',String(category===c))
      filters.append(b)
    }
    const other = choice('更多分类',{'':'更多分类',...Object.fromEntries(categories.filter(c=>!main.includes(c)).map(c=>[c,c]))},
      main.includes(category)?'':category)
    other.onchange = ()=>{category=other.value;update()}
    filters.append(other)
    sources.replaceChildren(icon(GitBranch),tags.length ? '匹配词' : 'GitHub 主题')
    if (tags.length) {
      tags.forEach(t=>sources.append(btn(t,()=>{
        tags = tags.filter(v=>v!==t); query.value = tags.join(' '); repos = []; update()
      },X,'sk-chip active')))
    } else {
      for (const t of config?.topics || []) {
        sources.append(btn(t,()=>{topic = topic===t?'':t;update()},undefined,'sk-chip'+(topic===t?' active':'')))
      }
      sources.append(btn('管理 GitHub 主题',()=>openPluginSettings(pane,'skills','topics'),Plus,'',true))
    }
    sources.append(box('sk-row sk-source-actions',sync.result,sync.supplement))
  }
  function changed() { void refresh() }
  async function read(item:Skill) {
    const doc = await import('./detail')
    if (signal.aborted || closeDetail) return
    const scroll = section.scrollTop
    const prev = document.activeElement as HTMLElement
    home.forEach(node=>node.hidden=true)
    const dispose = doc.openDetail(pane,item,()=>closeDetail?.(),changed)
    closeDetail = () => {
      closeDetail = undefined
      dispose()
      home.forEach(node=>node.hidden=false)
      section.scrollTop = scroll
      prev?.focus?.({preventScroll:true})
    }
  }
  function invalidateResults() {
    // A new query invalidates actions on the old cards immediately, including
    // during the input debounce before the next request has even started.
    listLife?.abort()
    results.inert = true
    results.setAttribute('aria-busy','true')
    return ++rev
  }
  function update(reset=true) {
    clearTimeout(timer)
    if (reset) { page = 1; section.scrollTop = 0 }
    const q = query.value.trim()
    if (!local && !!q !== searching) {
      searching = !!q
      if (searching) {
        browsingSort = sort.value
        sort.value = 'relevance'
      } else sort.value = browsingSort || config?.sort || 'research'
    }
    controlsState()
    const current = invalidateResults()
    if (local) {
      results.inert = false
      results.removeAttribute('aria-busy')
      results.replaceChildren(localList(pane,library,q,changed,expanded))
      return
    }
    const params = new URLSearchParams({q,sort:sort.value,topic,category,page:String(page),size:'12',grouped:'true'})
    if (repos.length) params.set('repos',repos.join(','))
    void api<Page>('catalog?'+params,undefined,signal).then(data=>{
      if (current !== rev || signal.aborted) return
      const grid = box('sk-grid')
      const pages = Math.ceil(data.total/data.size)
      if (page>Math.max(1,pages)) {
        page = Math.max(1,pages)
        update(false)
        return
      }
      results.replaceChildren()
      if (repos.length) {
        const links = box('sk-suggestions')
        for (const repo of repos) links.append(box('sk-row',repoAnchor(repo),btn('预览仓库',()=>importer(pane,changed,{repo}),undefined,'plain blue')))
        results.append(box('sk-row',el('strong','sk-grow','小技推荐的 GitHub 仓库'),btn('同步这些仓库',()=>sync.start({repos}),GitBranch),
          btn('清除推荐筛选',()=>{repos=[];update()},X,'plain',true)),links)
      }
      if (!data.total) {
        results.append(box('sk-empty',repos.length?'本地暂无匹配技能，可预览上方仓库或同步后再查看。':'没有匹配的技能。可调整条件或从 GitHub 同步。',
          btn('清空筛选',()=>search(''))))
        return
      }
      const title = q || category || topic || repos.length ? '匹配的技能包' : '全部技能包'
      const heading = box('sk-row sk-packages',el('h2','',title+' · '+data.total),box('sk-fill'))
      results.append(heading)
      const keywords = tags.length ? tags : q.split(/\s+/).filter(Boolean).slice(0,12)
      data.items.forEach((item,i)=>{
        const group = hasCollection(item)
        const paths = new Set(item.paths || [item.path])
        const installed = library.items.filter(v=>originOf(v).toLowerCase()===item.repo.toLowerCase() && paths.has(v.path))
        const current = !group && (installed.find(v=>v.version===item.version) ?? installed[0])
        const different = !!(config?.checkUpdates && current && item.version && item.version!==current.version)
        const count = group ? new Set(installed.map(v=>v.path)).size : Number(!!current)
        const download = () => importer(pane,changed,current ? {current,check:different} : {skill:item,group})
        const entry = card(item,count,()=>void read(item),download,keywords,
          !!tags.length && i===0 && page===1 && sort.value==='relevance',different)
        if (i===0) entry.dataset.guide = 'skills-package'
        grid.append(entry)
      })
      const descriptions = Array.from(grid.querySelectorAll<HTMLElement>('.sk-summary'))
        .filter(node=>/\p{L}/u.test(node.textContent||'') && !/\p{Script=Han}/u.test(node.textContent||''))
      if (descriptions.length) {
        listLife = new AbortController()
        heading.append(translations(grid,listLife.signal,descriptions))
      }
      results.append(grid)
      if (pages > 1) {
        const nav = box('sk-row sk-pages')
        const go = (value:number) => { page=value; section.scrollTop=0;update(false) }
        const prev = btn('上一页',()=>go(page-1),ChevronLeft,'plain',true)
        prev.disabled = page===1
        nav.append(prev)
        let last = 0
        for (const n of [...new Set([1,page-1,page,page+1,pages])].filter(n=>n>0 && n<=pages)) {
          if (last && n>last+1) nav.append('…')
          const item = btn(String(n),()=>go(n),undefined,'plain')
          if (n===page) item.setAttribute('aria-current','page')
          nav.append(item)
          last = n
        }
        const next = btn('下一页',()=>go(page+1),ChevronRight,'plain',true)
        next.disabled = page===pages
        nav.append(next)
        results.append(nav)
      }
    }).catch(e=>{
      if (!signal.aborted && current===rev) results.replaceChildren(box('sk-empty',errorLabel(e),btn('重试',changed)))
    }).finally(()=>{
      if (current===rev) {
        results.inert = false
        results.removeAttribute('aria-busy')
      }
    })
  }
  async function refresh(settings=false,reset=settings) {
    warning.textContent = ''
    try {
      if (settings || !config) {
        config = await api<Settings>('settings',undefined,signal)
        pane.dataset.hasToken = String(config.hasToken)
        sync.configure(config)
        if (reset) {
          browsingSort = config.sort
          sort.value = query.value.trim() ? 'relevance' : config.sort
        }
      }
      library = await api<Library>('library',undefined,signal)
    } catch(e) { if (!signal.aborted) warning.textContent = message(e) }
    if (!signal.aborted) update(reset || local)
  }
  query.oninput = () => {
    invalidateResults()
    tags = []; repos = []; remote.hidden = local || !query.value.trim()
    clearTimeout(timer); timer = window.setTimeout(()=>update(),180)
  }
  query.onkeydown = e => {
    if (e.key!=='Enter' || e.isComposing) return
    update()
    if (!local && query.value.trim()) query.dispatchEvent(new CustomEvent('skills:searched',{bubbles:true}))
  }
  sort.onchange = ()=>update()
  window.addEventListener('yy-skills-settings',e=>{
    const change = (e as CustomEvent).detail
    void refresh(true,!change?.token && !change?.sync)
  },{signal})
  lifecycle.prepare = async action => {
    if (pane.querySelector('dialog[open]')) throw Error('请先完成或关闭技能库操作。')
    if (host.querySelector('[data-waiting=true]')) throw Error('请先处理小技的待办问题。')
    if (action==='disable' && host.querySelector('[data-unsaved=true]')) throw Error('请先处理小技的草稿或队列。')
  }
  lifecycle.canUnload = () => !host.querySelector('[data-unsaved=true], [data-waiting=true], dialog[open]')
  lifecycle.resumed = () => { changed(); void sync.poll() }
  results.append(box('sk-empty','正在读取本地技能…'))
  void refresh(true)
  void sync.poll()
  return () => {
    life.abort()
    listLife?.abort()
    clearTimeout(timer)
    closeDetail?.()
    pane.querySelectorAll('dialog').forEach(d=>d.close())
    cleanup()
  }
}
