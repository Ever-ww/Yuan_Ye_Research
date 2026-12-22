import { Copy, Languages, Square, X } from 'lucide'
import { openPluginSettings } from '../contract'
import { botDestination } from '../../shared/orca'
import { box, btn, choice, el, icon, message, readPref, savePref } from './ui'
import { cached, digest, providers, translate } from './read-client'
import type { ProviderEntry } from '../../shared/translation'
import './reader.css'
export {clearTranslations} from './read-client'

type Piece = { original:HTMLElement; output:HTMLElement; text:string }
function splitText(root:HTMLElement) {
  const walker = document.createTreeWalker(root,NodeFilter.SHOW_TEXT)
  const nodes:Text[] = []
  for (let n=walker.nextNode(); n; n=walker.nextNode()) {
    if (!n.parentElement?.closest('pre,code,[data-math],button,.katex,svg') && /\p{L}/u.test(n.textContent||'')) nodes.push(n as Text)
  }
  const pieces:Piece[] = []
  for (const node of nodes) {
    const parts = Array.from(node.data)
    const group = document.createDocumentFragment()
    for (let i=0;i<parts.length;i+=4500) {
      const source = parts.slice(i,i+4500).join('')
      const text = source.trim()
      if (!text) { group.append(source); continue }
      const original = el('span','sk-original',text), output = el('span','sk-translated')
      output.hidden = true
      group.append(source.slice(0,source.indexOf(text)),original,output,source.slice(source.indexOf(text)+text.length))
      pieces.push({original,output,text})
    }
    node.replaceWith(group)
  }
  return pieces
}

export function translations(article:HTMLElement, life:AbortSignal, summaries?:HTMLElement[]) {
  const pref = readPref('translation',{id:'',model:'',target:'zh'})
  const language = choice('目标语言',{zh:'简体中文',en:'英语',ja:'日语',ko:'韩语',fr:'法语',de:'德语',es:'西班牙语'},summaries?'zh':pref.target)
  const mode = choice('阅读模式',{original:'原文',translation:'译文',both:'双语对照'})
  const status = el('small','sk-muted')
  const label = summaries?'翻译本页简介':'全文翻译'
  const full = btn(label,()=>open(),Languages,summaries?'plain blue':'')
  if (!summaries) full.dataset.guide = 'skills-full-translation'
  const stop = btn('停止翻译',()=>halt(),Square,'plain',true)
  const tools = box('sk-row sk-trans-tools',status,stop,mode,language,full)
  if (summaries) language.hidden = true
  let pieces:Piece[] = [], fingerprint:Promise<string>|undefined
  let active:AbortController|undefined, popup:HTMLElement|undefined
  let popupLife:AbortController|undefined
  stop.hidden = mode.hidden = true
  function display() {
    for (const pair of pieces) {
      pair.original.hidden = mode.value==='translation' && !!pair.output.textContent
      pair.output.hidden = mode.value==='original' || !pair.output.textContent
    }
    article.classList.toggle('sk-parallel',mode.value==='both')
  }
  mode.onchange = display
  function halt() {
    if (!active) return
    active.abort()
    active = undefined
    full.disabled = language.disabled = false
    stop.hidden = true
    status.textContent = '已停止'
  }
  function dismiss() {
    popupLife?.abort()
    popup?.remove()
    popup = undefined
  }
  async function documentTranslation(p:ProviderEntry, model:string, target:string) {
    const job = active = new AbortController()
    full.disabled = language.disabled = true
    stop.hidden = mode.hidden = false
    mode.value = 'translation'
    for (const piece of pieces) piece.output.textContent = ''
    display()
    let count = 0
    try {
      const key = JSON.stringify([await fingerprint,p.id,p.revision,p.botMode,p.agent,model,target])
      for (const pair of pieces) {
        job.signal.throwIfAborted()
        status.textContent = '翻译 '+count+' / '+pieces.length
        const answer = await cached(key+'\n'+pair.text,()=>translate(p,model,target,pair.text,job.signal,()=>{}))
        job.signal.throwIfAborted()
        pair.output.textContent = answer
        pair.original.hidden = mode.value==='translation'
        pair.output.hidden = mode.value==='original'
        count++
      }
      status.textContent = '翻译完成'
    } catch(e) {
      if (!job.signal.aborted) status.textContent = message(e)+' 可重新点击「'+label+'」。'
    } finally {
      if (active===job) {active=undefined; full.disabled=language.disabled=false; stop.hidden=true}
    }
  }
  function place(node:HTMLElement,rect:DOMRect) {
    const left=Math.min(window.innerWidth-node.offsetWidth-12,Math.max(12,rect.left))
    const top=rect.bottom+8+node.offsetHeight<window.innerHeight ? rect.bottom+8 : Math.max(8,rect.top-node.offsetHeight-8)
    node.style.left=Math.max(8,left)+'px'
    node.style.top=top+'px'
  }
  function open(text='', rect=full.getBoundingClientRect()) {
    dismiss()
    popupLife = new AbortController()
    const {signal}=popupLife
    const output = el('div','sk-result','正在检测 Read 翻译服务…')
    output.setAttribute('role','status')
    const copy = btn('复制译文',()=>navigator.clipboard.writeText(output.textContent||''),Copy,'plain',true)
    const head = box('sk-row',icon(Languages),el('strong','sk-grow',text?'划词翻译':label),copy,btn('关闭翻译',dismiss,X,'plain',true))
    const pop = popup = box('sk-translation',head,output)
    pop.setAttribute('role','dialog')
    copy.hidden = true
    article.closest('.sk-board')!.append(pop)
    place(pop,rect)
    if (!text && !pieces.length) {
      // A catalog card sends only its description. Never include the search,
      // recommendation text, repository metadata, or the rest of the grid.
      fingerprint = digest(summaries?'skill-summary-v1':article.textContent||'')
      pieces = summaries ? summaries.flatMap(splitText) : splitText(article)
    }
    if (text && Array.from(text).length>5000) {output.textContent='选段最多 5000 字符。';return}
    void providers(signal).then(list=>{
      if (signal.aborted) return
      const engine = choice('翻译引擎',Object.fromEntries(list.map(p=>[p.id,p.name+(p.configured?'':' · 未配置')])))
      engine.value = (list.find(p=>p.id===pref.id) || list.find(p=>p.configured) || list[0]).id
      const model = choice('模型',{})
      const dest = language.cloneNode(true) as HTMLSelectElement
      dest.value = language.value
      const submit = btn('允许并翻译',start,undefined,'primary')
      const settings = btn('配置 Read',()=>{openPluginSettings(article,'read',engine.value);dismiss()},undefined,'plain blue')
      output.before(box('sk-row',engine,dest),model)
      pop.append(box('sk-row',settings,box('sk-fill'),submit))
      const current = ()=>list.find(p=>p.id===engine.value)!
      function update() {
        const p = current()
        model.hidden = p.id==='orca' || p.kind!=='llm' || !p.models.length
        model.replaceChildren(...p.models.map(m=>new Option(m,m)))
        if (pref.id===p.id && p.models.includes(pref.model)) model.value=pref.model
        info()
      }
      function info() {
        const p = current()
        const service = p.id==='orca' ? 'Orca 小译 · '+botDestination(p,'小译') : [p.name,model.value].filter(Boolean).join(' · ')
        submit.disabled = !p.configured || !p.revision || (!text && !pieces.length)
        copy.hidden = true
        output.textContent = !p.configured ? p.botHint || '请先在 Read 中配置此服务。' :
          (!text && !pieces.length) ? '没有可翻译的正文。' :
          (text?'当前选段':summaries?'本页 '+pieces.length+' 条简介中未缓存的内容':'正文分为 '+pieces.length+' 段，未缓存的内容')+'将发送给 '+service+'。'+
          (p.local && p.id!=='orca'?'':'服务可能计费。')+(p.id==='orca'?'Orca 会保留聊天记录。':'')
        place(pop,rect)
      }
      async function start() {
        const p=current(), target=dest.value
        Object.assign(pref,{id:p.id,model:model.value,target})
        savePref('translation',pref)
        if (!text) {
          language.value=target
          dismiss()
          await documentTranslation(p,model.value,target)
          return
        }
        submit.disabled=engine.disabled=dest.disabled=model.disabled=true
        output.textContent='正在翻译…'
        try {
          const value = await translate(p,model.value,target,text,signal,s=>{output.textContent=s;place(pop,rect)})
          output.textContent=value
          copy.hidden=false
        } catch(e) {output.textContent=message(e)}
        finally {
          submit.disabled=engine.disabled=dest.disabled=model.disabled=false
          submit.textContent='重新翻译'
          place(pop,rect)
        }
      }
      engine.onchange=update
      model.onchange=dest.onchange=info
      update()
      engine.focus({preventScroll:true})
    }).catch(e=>{output.textContent=message(e)})
  }

  function selection() {
    const selected = document.getSelection()
    if (!selected?.rangeCount || selected.isCollapsed || !article.contains(selected.getRangeAt(0).commonAncestorContainer)) return
    const text = selected.toString().trim()
    if (!text) return
    const rect = selected.getRangeAt(0).getBoundingClientRect()
    dismiss()
    const action = btn('翻译',()=>open(text,rect),Languages,'sk-translate-selection')
    action.onmousedown = event=>event.preventDefault()
    popup=action
    article.closest('.sk-board')!.append(action)
    place(action,rect)
  }
  if (!summaries) {
    article.addEventListener('pointerup',()=>setTimeout(()=>{if (!life.aborted) selection()},0),{signal:life})
    article.addEventListener('keyup',e=>{if (e.shiftKey) selection()},{signal:life})
  }
  document.addEventListener('pointerdown',e=>{if (popup && !popup.contains(e.target as Node)) dismiss()},{signal:life})
  document.addEventListener('keydown',e=>{if (e.key==='Escape') dismiss()},{signal:life})
  life.addEventListener('abort',()=>{dismiss();halt()},{once:true})
  return tools
}
