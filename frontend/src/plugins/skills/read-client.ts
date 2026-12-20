import type { ProviderEntry } from '../../shared/translation'

async function read(path:string,signal:AbortSignal,body?:object) {
  const response = await fetch('/api/read/'+path,{signal,redirect:'error',cache:'no-store',
    method:body?'POST':'GET', headers:body?{'Content-Type':'application/json','X-YY-Action':'1'}:undefined,
    body:body?JSON.stringify(body):undefined})
  if (!response.ok) {
    const result = await response.json().catch(()=>null)
    throw Error(typeof result?.detail==='string'?result.detail:'无法连接 Read 翻译服务。')
  }
  return response
}
export async function providers(signal:AbortSignal):Promise<ProviderEntry[]> {
  const list = await (await read('providers',signal)).json()
  if (!Array.isArray(list) || !list.length) throw Error('Read 未返回可用的引擎列表。')
  return list.filter(p=>p?.id && Array.isArray(p.models) && !p.agentOverride)
}
export async function translate(p:ProviderEntry,model:string,target:string,text:string,signal:AbortSignal,show:(value:string)=>void) {
  const response = await read('translate?stream=true',signal,{provider:p.id,model,revision:p.revision,text,source:'auto',target})
  if (!response.headers.get('content-type')?.includes('ndjson')) {
    const result = await response.json()
    if (typeof result?.text !== 'string' || !result.text.trim()) throw Error('未收到有效译文。')
    return result.text as string
  }
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffer='', partial='', final=''
  try {
    while (true) {
      const {value,done} = await reader.read()
      buffer += value||''
      const lines = buffer.split('\n')
      buffer = done?'':lines.pop()!
      for (const line of lines.filter(s=>s.trim())) {
        const frame = JSON.parse(line)
        if (typeof frame.detail === 'string') throw Error(frame.detail)
        if (typeof frame.delta === 'string') { partial+=frame.delta; show(partial) }
        else if (typeof frame.text === 'string') final = frame.text
      }
      if (done) break
    }
  } finally { void reader.cancel().catch(()=>{}) }
  if (!final.trim()) throw Error('翻译中断，未收到完整译文。')
  return final
}

// Bounded local cache of completed fragments only. The key incorporates the
// document digest, recipient revision, model, language and source passage.
const cacheName = 'yy.skills.readme.v1'
export async function clearTranslations() {
  if ('caches' in window) await caches.delete(cacheName)
}
export async function digest(text:string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('')
}
export async function cached(key:string,produce:()=>Promise<string>) {
  const cache = await window.caches?.open(cacheName).catch(()=>undefined)
  const path = '/__skills_translations__/'+await digest(key)
  const saved = await cache?.match(path).catch(()=>null)
  if (saved) return saved.text()
  const value = await produce()
  try {
    if (cache) {
      await cache.put(path,new Response(value))
      const entries = await cache.keys()
      if (entries.length>2000) await Promise.all(entries.slice(0,200).map(entry=>cache.delete(entry)))
    }
  } catch { /* Quota or disabled storage must not discard a completed result. */ }
  return value
}
