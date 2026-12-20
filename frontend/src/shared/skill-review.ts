import './skill-review.css'

export const skillRisk = '开源不代表安全。恶意指令或脚本可能诱导 Agent 执行命令、修改或删除文件、泄露密钥和未公开论文。请自行审查来源、许可证、指令、配套文件和所需权限。静态检查与小技审查仅供参考。'

type Review = { name:string; text:string; files?:string[]; origin?:string; version?:string;
  warnings?:string[]; path?:string; commit?:string }
type Read = (file:string)=>Promise<{text?:string;binary?:boolean}>

// Never split a surrogate pair at the excerpt boundary.
const excerpt = (text:string, limit:number) => text.slice(0,limit).replace(/[\uD800-\uDBFF]$/,'')

function element<K extends keyof HTMLElementTagNameMap>(tag:K, text = '') {
  const node = document.createElement(tag)
  node.textContent = text
  if (node instanceof HTMLButtonElement) node.type = 'button'
  return node
}

export function reviewButton(item:Review, host:HTMLElement, read?:Read) {
  const trigger = element('button','让小技审查')
  trigger.className = 'yy-review-trigger'
  trigger.onclick = () => {
    const d = element('dialog')
    d.className = 'yy-review'
    d.setAttribute('aria-label','让小技审查')
    const controller = new AbortController()
    const files = (item.files || []).filter(f=>f!=='SKILL.md')
    const head = element('header')
    head.append(element('strong','小技审查 · '+item.name),element('code',item.version?.slice(0,10)))
    const content = element('section')
    content.append(element('p','将当前技能的 SKILL.md、来源、文件名和风险提示交给 Orca 小技，在独立对话中审查。内容会发送给其模型，可能计费并保留记录。请勿发送敏感内容。'))
    const choices = element('fieldset')
    choices.append(element('legend','附加文本文件（可选，最多 4 个）'))
    const options = files.map(file=>{
      const label = element('label'), input = element('input')
      input.type = 'checkbox'
      label.append(input,element('span',file))
      choices.append(label)
      return {file,input}
    })
    if (files.length && read) content.append(choices)
    else if (files.length) content.append(element('p','此来源仅提供文件名，未读取配套文件正文。'))
    const status = element('p')
    status.setAttribute('role','status')
    const report = element('div')
    report.className = 'yy-review-result'
    content.append(element('p','YY 要求小技只审查文本，不会自动批准工具操作。Orca 已授予的工具权限仍生效，建议先核对。'))
    const limits = element('p','说明最多发送 16,000 字，列出前 60 个文件名。每个附加文件最多 3,000 字，未勾选和截断的正文不会审查。')
    content.append(limits, status, report, element('small',skillRisk))
    const foot = element('footer'), close = element('button','关闭'), send = element('button','确认发送给小技')
    close.onclick = ()=>d.close()
    foot.append(close,send)
    d.append(head,content,foot)
    host.append(d)
    const parent = host.closest('dialog')
    const dismiss = ()=>d.close()
    parent?.addEventListener('close',dismiss,{once:true})
    d.onclose = ()=>{
      controller.abort()
      parent?.removeEventListener('close',dismiss)
      d.remove()
    }
    d.showModal()
    send.onclick = async ()=>{
      if (send.disabled) return
      const selected = options.filter(o=>o.input.checked)
      if (selected.length>4) { status.textContent = '一次最多选择 4 个文件。'; return }
      choices.disabled = send.disabled = true
      let dispatched = false
      try {
        const extras = []
        status.textContent = '正在核对审查范围…'
        for (const {file} of selected) {
          const source = await read!(file)
          if (source.binary || typeof source.text!=='string') throw Error(file+' 不支持文本审查，请取消勾选。')
          extras.push({file, text:excerpt(source.text,3000), truncated:source.text.length>3000})
        }
        const data = JSON.stringify({
          name:item.name, version:item.version, commit:item.commit, origin:item.origin, path:item.path,
          warnings:item.warnings, instructions:excerpt(item.text,16000), truncated:item.text.length>16000,
          files:files.slice(0,60), fileCount:files.length, excerpts:extras,
        })
        if (data.length>40000) throw Error('审查内容过多，请减少附加文件。')
        if (/github_pat_|gh[pousr]_[\w-]{8,}|#pairing=|orca:\/\/|-----BEGIN [\w ]*PRIVATE KEY-----|\bsk-[A-Za-z0-9_-]{20,}/i.test(data))
          throw Error('内容可能包含密钥或配对信息，已阻止发送。请先人工核对。')
        controller.signal.throwIfAborted()
        dispatched = true
        status.textContent = '小技正在审查当前技能…'
        const response = await fetch('/api/skills/agent/review',{method:'POST',cache:'no-store',redirect:'error',
          signal:controller.signal,headers:{'Content-Type':'application/json','X-YY-Action':'1'},
          body:JSON.stringify({confirm:true,content:data})})
        const result = await response.json().catch(()=>null)
        if (!response.ok || !result?.text) throw Error(result?.detail || '请先启动 Skills 并在广场创建小技。')
        const shortened = item.text.length>16000 || extras.some(file=>file.truncated)
        status.textContent = '已审查 SKILL.md 和 '+extras.length+' 份附加文本。'+
          (shortened?'部分正文已截断。':'')+(files.length>extras.length?'另有 '+(files.length-extras.length)+' 份文件未审查。':'')+
          '请自行决定是否下载。'
        report.textContent = result.text
        send.hidden = true
        report.scrollIntoView({block:'nearest'})
      } catch (error) {
        if (controller.signal.aborted) return
        status.textContent = error instanceof Error ? error.message : '未收到完整结果，请核对小技对话。'
        if (dispatched) send.textContent = '重新发送给小技'
        choices.disabled = send.disabled = false
      }
    }
  }
  return trigger
}
