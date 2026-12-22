import { Bot, ChevronDown, FileText, Folder, PanelLeft, Plus, Search, Send, Server } from 'lucide'
import { icon, tool } from '../../shared/bot-tools'
import { practiceLayer, type TourPractice } from '../../shared/tour'
import { agentRow } from './diagnostics'
import { pairingView } from './pairing'
import { statusView } from './panel'
import './settings.css'
import './practice.css'

// Orca owns its frame, pairing and tools. No interactive example is wired to
// a real operation, even if a user already has a connected session.
function install() {
  const view = statusView()
  view.querySelector('.orca-status-card')!.removeAttribute('data-guide')
  view.querySelector('.orca-status-title')!.textContent = '首次使用 Orca'
  view.querySelector('.orca-status-detail')!.textContent = '按提示安装 Orca，即可在本机启动后台。'
  view.querySelector<HTMLElement>('.orca-actions')!.hidden = false
  view.querySelector('.orca-retry')!.remove()
  const button = view.querySelector<HTMLButtonElement>('.orca-primary')!
  button.dataset.guide = 'agent-guide-start'
  button.hidden = false
  button.textContent = '下载 Orca'
  return view
}

function pairing() {
  const bar = pairingView('orca-pair-example')
  bar.querySelector<HTMLButtonElement>('.orca-pair-action')!.dataset.guide = 'agent-guide-connect'
  bar.querySelector('.orca-pair-hide')!.remove()
  const view = document.createElement('div')
  view.className = 'orca-workspace'
  view.innerHTML = '<div class="ag-center"><section class="ag-pair"><h3>Connect to Orca</h3>' +
    '<p>从顶部连接本机 Orca，无需填写下方表单。</p>Server name<div>Orca Server</div>' +
    'Pairing URL or code<div>orca://pair?code=…</div></section></div>'
  view.querySelector('h3')!.prepend(icon(Server))
  view.prepend(bar)
  return view
}

function checks() {
  const view = document.createElement('div')
  view.className = 'ag-center'
  view.innerHTML = '<section class="agent-settings"><b>YY 设置　 /　 Agent</b>' +
    '<div class="command-checks"><header><h3>智能体运行环境</h3><button data-guide="agent-guide-check">重新检测</button></header>' +
    '<p>示例结果，仅展示如何核对本机程序。展开条目查看说明。</p><ul></ul></div></section>'
  view.querySelector('ul')!.append(
    agentRow({id:'codex',name:'Codex',status:'found',source:'path'},'local-default'),
    agentRow({id:'claude',name:'Claude Code',status:'found',source:'managed'},'local-default'),
    agentRow({id:'gemini',name:'Gemini CLI',status:'unknown',source:'default',reason:'not-on-path'},'local-default'),
  )
  return view
}

function workspace(step:string) {
  const view = document.createElement('div')
  view.className = 'ag-project'
  view.dataset.step = step
  const aside = document.createElement('aside')
  aside.innerHTML = '<header>Orca</header><div class="ag-search">搜索</div>'
  aside.querySelector('header')!.append(icon(PanelLeft))
  aside.querySelector('.ag-search')!.prepend(icon(Search))
  for (const [id,name,shape,text] of [
    ['bot','Bots',Bot,'科研助手'], ['project','项目',Folder,'论文实验'],
  ] as const) {
    const head = document.createElement('header')
    const add = tool('添加'+name,Plus)
    add.dataset.guide='agent-guide-'+id
    add.disabled=step!==id
    head.append(name,add)
    const item = document.createElement('div')
    item.append(icon(shape),text)
    aside.append(head,item)
  }
  const chat = document.createElement('section')
  chat.innerHTML = '<header>论文实验　/　新对话</header><div class="ag-content"></div>' +
    '<div class="ag-input">向智能体发送消息…<div><span>＋</span>' +
    '<button data-guide="agent-guide-model" aria-expanded="false">Codex · GPT-6.3-Astra · Low</button></div></div>'
  const pick = chat.querySelector('button')!
  pick.append(icon(ChevronDown,14))
  pick.after(icon(Send))
  const menu = document.createElement('div')
  menu.className='ag-model'
  menu.dataset.guide='agent-guide-menu'
  menu.innerHTML='<span>Harness<b>Codex</b></span><span>模型<b>GPT-6.3-Astra</b></span><span>思考强度<b>Low</b></span>'
  menu.hidden = true
  pick.before(menu)
  pick.onclick = ()=>{
    menu.hidden = !menu.hidden
    pick.setAttribute('aria-expanded',String(!menu.hidden))
  }
  const messages = chat.querySelector<HTMLElement>('.ag-content')!
  if (step==='review'||step==='bot') {
    messages.innerHTML = '<p>帮我补充实验设置，并检查编译结果。</p>' +
      '<small>已确认工作目录　·　论文实验</small><h3>已更新实验设置，编译通过。</h3>' +
      '<p>保持原来的数据划分和评价指标，补充重复实验的次数。</p>' +
      '<details open><summary data-guide="agent-guide-diff">main.tex <span>+1　−1　⌄</span></summary>' +
      '<code>− We report the mean score.</code><code>+ We report the mean score over five runs.</code></details>'
    messages.querySelector('summary')!.prepend(icon(FileText))
  } else messages.innerHTML = '<strong>想一起完成什么？</strong>'
  view.append(aside,chat)
  return view
}

export function agentPractice(panel:HTMLElement):TourPractice {
  const layer = practiceLayer(panel)
  layer.classList.add('ag-practice')
  const badge = document.createElement('small')
  badge.className='ag-demo'
  badge.textContent='离线示例'
  return {
    show(step) {
      const view = step==='start' ? install() : step==='pair' ? pairing() :
        step==='environment' || step==='login' ? checks() : workspace(step==='controls'?'model':step)
      layer.replaceChildren(view,badge)
    },
    dispose:()=>layer.remove(),
  }
}
