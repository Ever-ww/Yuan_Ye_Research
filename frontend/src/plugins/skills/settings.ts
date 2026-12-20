import { Clock, CloudDownload, ExternalLink, FolderOpen, GitBranch, Languages, RefreshCw } from 'lucide'
import { api, sorts, type Settings } from './api'
import { indexStatus } from './index-status'
import { box, btn, choice, el, icon, input, link, message } from './ui'
import './settings.css'

function toggle(label:string, checked:boolean, changed?:()=>void) {
  const item = el('button','plugin-toggle')
  item.type = 'button'
  item.setAttribute('role','switch')
  item.setAttribute('aria-label',label)
  item.setAttribute('aria-checked',String(checked))
  item.append(el('span','switch-thumb'))
  const on = () => item.getAttribute('aria-checked') === 'true'
  item.onclick = () => { item.setAttribute('aria-checked',String(!on())); changed?.() }
  return {on, row:box('sk-conf-between',label,item)}
}

function heading(title:string, shape:typeof Clock) {
  const node = el('h3')
  node.append(icon(shape),title)
  return node
}

function field(label:string, control:HTMLElement) {
  const node = el('label','sk-conf-field')
  node.append(label,control)
  return node
}

function report() {
  const status = el('span','sk-conf-report')
  status.setAttribute('role','status')
  let busy = false
  async function perform(control:HTMLFieldSetElement, task:()=>Promise<string>) {
    if (busy) return
    control.disabled = busy = true
    status.classList.remove('error')
    status.textContent = '请稍候…'
    try { status.textContent = await task() }
    catch (error) { status.textContent = message(error); status.classList.add('error') }
    finally { control.disabled = busy = false }
  }
  return {status, perform}
}

function github(config:Settings, signal:AbortSignal) {
  const form = el('fieldset')
  const token = input('GitHub Token','','password')
  token.autocomplete = 'off'
  token.maxLength = 512
  token.spellcheck = false
  signal.addEventListener('abort',()=>{token.value=''}, {once:true})
  const {status,perform} = report()
  const info = el('span','sk-conf-note')
  const apply = link('申请 GitHub Token','https://github.com/settings/personal-access-tokens/new')
  apply.append(icon(ExternalLink,13))
  function update(saved:boolean) {
    info.textContent = saved ? '已保存 Token' : '匿名访问'
    remove.hidden = !saved
    token.value = ''
    token.placeholder = saved ? '输入新的 Token 以替换' : 'GitHub Token（可选）'
    save.disabled = true
  }
  const test = btn('测试连接',()=>perform(form,async()=>{
    const value = token.value.trim()
    const {remaining} = await api<{remaining?:number}>('test',value ? {token:value} : {},signal)
    return '连接成功'+(typeof remaining === 'number' ? ' · 剩余 '+remaining+' 次常规请求' : '')
  }))
  const change = (value:string)=>perform(form,async()=>{
    const result = await api<Settings>('settings',{token:value},signal)
    update(result.hasToken)
    window.dispatchEvent(new CustomEvent('yy-skills-settings',{detail:{token:true}}))
    return result.hasToken ? 'Token 已保存' : '已清除本机 Token'
  })
  const remove = btn('清除 Token',()=>change(''))
  const save = btn('保存 Token',()=>change(token.value.trim()),undefined,'primary')
  token.oninput = () => { save.disabled = !token.value.trim(); status.textContent = '' }
  update(config.hasToken)
  form.append(box('sk-conf-between',heading('GitHub 连接',GitBranch),info),apply,
    el('p','','搜索本地索引无需 Token。直接搜索 GitHub 或下载时遇到限流，可填写只读 Token。申请时选择 Public repositories 即可。'),
    token,box('sk-conf-actions',status,remove,test,save))
  return form
}

function catalog(config:Settings, signal:AbortSignal) {
  const form = el('fieldset')
  const {status,perform} = report()
  const repo = input('公共索引仓库',config.catalogRepo || '')
  repo.placeholder = '作者/仓库 或 https://github.com/作者/仓库'
  repo.maxLength = 256
  repo.spellcheck = false
  const automatic = toggle('自动更新公共索引',config.catalogAuto ?? true)
  const index = indexStatus(config,signal)
  const save = btn('保存索引设置',()=>perform(form,async()=>{
    const name = repo.value.trim().replace(/^https:\/\/github\.com\//i,'').replace(/\/$/,'').replace(/\.git$/i,'')
    if (repo.value.trim() && (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/.test(name) || /\/\.{1,2}$/.test(name)))
      throw Error('请填写公开的 GitHub 仓库地址或「作者/仓库」。')
    const value = await api<Settings>('settings',{catalogRepo:name,catalogAuto:automatic.on()},signal)
    repo.value = value.catalogRepo
    index.update(value)
    window.dispatchEvent(new Event('yy-skills-settings'))
    return name ? '已保存，可点击「立即同步」更新目录。' : '已清除仓库地址。'
  }),undefined,'primary')
  form.append(box('sk-conf-between',heading('公共技能索引',CloudDownload),index.badge),index.view,
    field('公共索引仓库',repo),
    el('p','','只填写发布 YY 技能索引的公开仓库。普通技能仓库请在广场中导入。'),
    automatic.row,
    el('p','','开启后，Skills 启动时检查一次，之后每小时检查更新。只同步目录，技能按需下载。'),
    box('sk-conf-actions',status,save))
  return form
}

function discovery(config:Settings, signal:AbortSignal) {
  const form = el('fieldset')
  const {status,perform} = report()
  const topics = input('GitHub 主题', config.topics.join(', '))
  const keywords = input('补充关键词', config.keywords.join(', '))
  const sort = choice('默认排序',sorts,config.sort)
  const time = input('同步时间',config.syncTime,'time')
  const automatic = toggle('每天自动同步',config.autoSync,()=>{time.disabled = !automatic.on()})
  time.disabled = !automatic.on()
  const updates = toggle('提示已下载技能的新版本',config.checkUpdates)
  const words = (value:string) => [...new Set(value.split(/[,，、]/).map(x=>x.trim()).filter(Boolean))]
  const save = btn('保存设置',()=>perform(form,async()=>{
    const tags = words(topics.value.toLowerCase()), terms = words(keywords.value)
    if (!tags.length && !terms.length) throw Error('请至少填写一个主题或关键词。')
    if (tags.length > 24 || tags.some(t=>!/^[a-z0-9][a-z0-9-]{0,49}$/.test(t)))
      throw Error('最多 24 个主题，每个主题可用英文字母、数字和连字符，长度不超过 50。')
    if (terms.length > 24 || terms.some(t=>t.length > 72 || !/^[\p{L}\p{N}_ +.-]+$/u.test(t)))
      throw Error('最多 24 个关键词，每个限 72 个字，请使用文字、数字、空格或 + - . _。')
    if (!time.value) throw Error('请填写同步时间。')
    const saved = await api<Settings>('settings',{topics:tags,keywords:terms,autoSync:automatic.on(),
      syncTime:time.value,sort:sort.value,checkUpdates:updates.on()},signal)
    topics.value = saved.topics.join(', ')
    keywords.value = saved.keywords.join(', ')
    window.dispatchEvent(new Event('yy-skills-settings'))
    return '已保存'
  }),undefined,'primary')
  form.append(heading('发现与同步',Clock),
    field('GitHub 主题',topics),field('补充关键词',keywords),
    el('p','','用逗号分隔多个值。点击广场上的「补充采集」会由本机按这些条件搜索 GitHub，消耗本机 API 额度。'),
    box('sk-conf-between','默认排序',sort),automatic.row,
    box('sk-conf-between','同步时间（本机时间）',time),
    el('p','','每天自动同步会定时执行本机补充采集。仅在 Skills 服务运行时执行，当天错过时间会在启动后补一次。'),
    updates.row,box('sk-conf-actions',status,save))
  return form
}

function storage(signal:AbortSignal) {
  const form = el('fieldset')
  const {status,perform} = report()
  const directory = el('code','','读取中…')
  void api<{directory:string}>('library/directory',undefined,signal)
    .then(result=>{directory.textContent = result.directory})
    .catch(error=>{directory.textContent = message(error)})
  const read = el('span','sk-conf-note')
  async function check() {
    refresh.disabled = true
    read.textContent = '正在检测…'
    try {
      const result = await fetch('/api/yy/services/read',{cache:'no-store',redirect:'error',
        signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])})
      if (!result.ok) throw Error()
      read.textContent = (await result.json()).state === 'running' ? 'Read 已启动' : 'Read 未启动'
    } catch { read.textContent = 'Read 暂不可用' }
    finally { refresh.disabled = false }
  }
  const refresh = btn('重新检测',check,RefreshCw)
  const clear = btn('清除缓存',()=>{clear.hidden=true; confirmation.hidden=false; cancel.focus()})
  const cancel = btn('取消',()=>{confirmation.hidden=true; clear.hidden=false; clear.focus()})
  const confirm = btn('确认清除',()=>perform(form,async()=>{
    const {clearTranslations} = await import('./translation')
    await api('cache/clear',{},signal)
    await clearTranslations()
    confirmation.hidden = true
    clear.hidden = false
    return '已清除文档与全文翻译缓存'
  }))
  const confirmation = box('sk-conf-actions',el('p','','清除后需重新下载文档及翻译，可能产生费用。'),cancel,confirm)
  confirmation.hidden = true
  form.append(heading('本机技能库',FolderOpen),field('默认下载目录',directory),
    el('p','','启动 YY 前可通过环境变量 YY_SHARED_SKILLS_DATA 指定目录。更改后不会搬迁原有数据。'),
    box('sk-conf-between',heading('Read 翻译',Languages),box('sk-conf-actions',read,refresh)),
    el('p','','翻译引擎由 Read 管理。清除缓存会移除文档与全文译文，保留技能目录和已下载的技能。'),
    box('sk-conf-actions',status,clear),confirmation)
  void check()
  return form
}

export function mount(host:HTMLElement) {
  const root = box('sk-settings')
  const controller = new AbortController()
  const {signal} = controller
  host.append(root)
  let disposeBot: (()=>void) | undefined
  async function load() {
    root.replaceChildren(el('p','','正在读取 Skills 设置…'))
    try {
      const config = await api<Settings>('settings',undefined,signal)
      if (signal.aborted) return
      const bot = box('sk-conf-bot')
      const connection = github(config,signal)
      const shared = catalog(config,signal)
      const sources = discovery(config,signal)
      root.replaceChildren(bot,shared,connection,sources,storage(signal))
      const target = host.dataset.section === 'topics' ? sources : host.dataset.section === 'token' ? connection :
        host.dataset.section === 'catalog' ? shared : undefined
      if (target) {
        target.scrollIntoView({block:'start'})
        target.querySelector('input')?.focus({preventScroll:true})
      }
      try {
        const {mountBotSettings} = await import('./chat')
        if (!signal.aborted) disposeBot = mountBotSettings(bot)
      } catch { bot.textContent = '小技设置暂时无法加载。' }
    } catch (error) {
      if (!signal.aborted) root.replaceChildren(el('p','',message(error)),btn('重试',load))
    }
  }
  void load()
  return ()=>{controller.abort(); disposeBot?.(); root.remove()}
}
