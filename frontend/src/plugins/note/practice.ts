import {
  ArrowUp, Book, Bot, CalendarClock, Cable, FileText, Folder, Link, PanelLeftClose,
  Paperclip, Plug, Plus, RefreshCw, Search, Settings, Settings2, SquarePen, Tags,
} from 'lucide'
import { practiceLayer, type TourPractice } from '../../shared/tour'
import { icon, tool } from './split'
import { automationView } from './automation'
import { chatIntro, chatShortcuts } from './chat'
import './practice.css'

// Never navigate the live NoteDiscovery frame: doing so could autosave a draft
// or change the user's recent notes. This small notebook only exists in memory.
const folders = [
  ['方法','可复用的步骤、公式与验证方法'], ['个人笔记','自己的日记、想法和阅读摘录'],
  ['论文','Read 论文摘要与来源'], ['思路','每篇在写论文的计划与论证'],
  ['引用','可以引用的证据和出处'], ['元数据','检索线索、作者与资料来源'],
]
const notes = [
  ['实验计划', 50, 49, '比较两种数据划分策略下的模型表现。'],
  ['交叉验证', 78, 57, '把数据分成五份，轮流将其中一份留作验证，最后汇总五次得分。'],
  ['分层抽样', 59, 80, '让每一折的类别比例尽量接近总体。'],
  ['表格学习', 42, 24, '比较交叉验证与单次划分下的分类结果。'],
  ['文献阅读清单', 20, 68, '核对训练集和测试集的划分方式。'],
  ['指标选择', 79, 24, '核对参考文献对宏平均 F1 的定义。'],
  ['数据划分', 20, 36, '对比固定随机种子下的两种划分策略。'],
] as const
const edges = [[0,1],[0,2],[0,3],[3,1],[1,2],[3,5],[1,5],[4,3],[4,1],[6,3]]

function sampleGraph(open: (i:number)=>void) {
  const view = document.createElement('div')
  view.className = 'ng-map'
  view.dataset.tourReveal = ''
  view.innerHTML = '<small>单击选择 · 双击打开笔记</small><div><svg viewBox="0 0 100 100" aria-hidden="true">' +
    '<defs><marker id="ng-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">' +
    '<path d="M0 0L10 5L0 10Z" fill="currentColor"/></marker></defs>' +
    edges.map(([from,to])=>{
      const [,x,y] = notes[from], [,tx,ty] = notes[to]
      const stop = 3.5/Math.hypot(tx-x,ty-y)
      return `<line x1="${x}" y1="${y}" x2="${tx-stop*(tx-x)}" y2="${ty-stop*(ty-y)}" marker-end="url(#ng-arrow)"/>`
    }).join('') + '</svg></div>'
  const field = view.querySelector('div')!
  notes.forEach(([name,x,y],i)=>{
    const node = document.createElement('button')
    node.style.left = x+'%'
    node.style.top = y+'%'
    node.textContent = name
    node.setAttribute('aria-pressed', String(!i))
    node.onclick = e=>{
      if (!e.detail || e.detail === 2) return open(i)
      field.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed','false')
      node.setAttribute('aria-pressed','true')
    }
    field.append(node)
  })
  return view
}

function notebook(step:string) {
  const view = document.createElement('div')
  view.className = 'ng-book'
  const first = ['vault','folders','first-note'].includes(step)
  const rail = document.createElement('div')
  rail.className = 'ng-rail'
  const graph = tool('图谱',Link)
  graph.dataset.guide = 'note-guide-graph'
  rail.append(icon(Book),icon(Folder),icon(Search),icon(Tags),icon(FileText),icon(PanelLeftClose),graph,icon(Settings))
  const files = document.createElement('div')
  files.className = 'ng-files'
  files.innerHTML = '<header>文件 <button data-guide="note-guide-new">＋ New</button></header>' +
    '<div data-guide="note-guide-folders">'+folders.map(([name])=>
      (name==='思路' && step==='ideas' ? '<div data-guide="note-guide-ideas">⌄　思路<div>　 论文实验</div></div>' :
        '<div>›　'+name+'</div>')+(!first && name==='个人笔记'
        ? step==='personal' ? '<div data-guide="note-guide-personal"><div>　› 日记</div><div>　› Agent日记</div><div>　› Read个人笔记</div></div>'
          : '<div>　⌄ 日记</div><div class="ng-active">　　 实验计划</div><div>　　 文献阅读清单</div>' : '')
    ).join('')+'</div><div data-guide="note-guide-file" class="'+(first?'ng-active':'')+'">AGENTS</div><div data-guide="note-guide-register"><div>index</div><div>logs</div></div>'
  const content = document.createElement('article')
  view.append(rail,files,content)
  const preview = (index:number) => {
    graph.setAttribute('aria-pressed','false')
    const [name,,,description] = notes[index]
    content.innerHTML = `<header>${name}</header><div class="ng-tools">编辑　 分屏　 <b>预览</b></div>
      <small>#机器学习　 #模型评估</small><h1>${name}</h1><p>${description}</p>` +
      (index===0 ? '<h2>相关笔记</h2><ul><li>参考论文　论文/表格学习</li><li>评估方法　方法/交叉验证</li><li>划分策略　方法/分层抽样</li></ul>' +
      '<h2>实验步骤</h2><ol><li>对比随机划分与分层划分。</li><li>保持模型及预处理流程一致。</li><li>记录各折 F1，比较均值与标准差。</li></ol>' : '')
  }
  if (first) {
    content.innerHTML = '<header>AGENTS</header><div class="ng-tools">编辑　 分屏　 <b>预览</b></div>' +
      '<h1>YY 科研笔记编写指南</h1><p>先确定材料来自哪里，准备支持什么判断，再决定放在哪个目录。一条笔记只回答一个核心问题。</p>' +
      '<h2>六个目录怎么用</h2><table><thead><tr><th>目录</th><th>存放内容</th></tr></thead><tbody>' +
      folders.map(([name,desc])=>`<tr><td>${name}</td><td>${desc}</td></tr>`).join('')+'</tbody></table>'
  } else if (step==='links'||step==='metadata') {
    content.innerHTML = `<header>实验计划</header><div class="ng-tools"><b>编辑</b>　 分屏　 预览</div>
      <pre><span data-guide="note-guide-metadata">---
title: "实验计划"
type: "个人笔记"
domain: "机器学习"
tags: [表格学习, 模型评估]
created: "2026-12-22"
status: "待整理"
source: "本人"
---</span>

# 实验计划

数据划分会影响表格分类模型的表现吗？

## 相关笔记

<span data-guide="note-guide-links">- 参考论文　[[论文/表格学习]]
- 评估方法　[[方法/交叉验证]]
- 划分策略　[[方法/分层抽样]]</span></pre>`
  } else if (step==='graph-view') {
    graph.onclick = ()=>{
      graph.setAttribute('aria-pressed','true')
      content.replaceChildren(sampleGraph(preview))
    }
    graph.click()
  } else preview(0)
  return view
}

function assistant(step:string) {
  const chat = document.createElement('aside')
  chat.className = 'yn-chat'
  chat.innerHTML = '<div class="yn-head"><span class="yn-name">小记</span><small>示例</small></div>' +
    '<div class="yn-scroll"></div><div class="yn-foot"><div class="yn-compose"><textarea disabled placeholder="询问笔记，或整理出主题卡…" rows="2"></textarea><div class="yn-bar"></div></div></div>'
  const header = chat.querySelector('.yn-head')!
  const scroll = chat.querySelector('.yn-scroll')!
  const foot = chat.querySelector('.yn-foot')!
  header.prepend(icon(Bot,21))
  header.append(icon(RefreshCw),icon(Plug))
  const ready = ['shortcuts','choices','papers','diary'].includes(step)
  if (ready) {
    const calendar = tool('小记自动化',CalendarClock)
    calendar.dataset.guide = 'note-guide-calendar'
    header.append(icon(Cable),'MCP',calendar)
    const {shortcuts,summary,wiki} = chatShortcuts()
    shortcuts.dataset.guide = 'note-guide-shortcuts'
    foot.prepend(shortcuts)
    const answer = (isWiki:boolean) => {
      scroll.innerHTML = '<div class="yn-log"><div class="yn-user"><div class="yn-text"></div></div>' +
        '<div class="yn-speaker">小记</div><div class="yn-text"></div></div>'
      const [prompt, response] = scroll.querySelectorAll('.yn-text')
      prompt.textContent = isWiki?'整理 Wiki，列出验证方法及来源。':'总结当前笔记《实验计划》，列出需要核对的事项。'
      response.innerHTML = isWiki
        ? '<b>模型评估</b><p>通过交叉验证评估结果的稳定性。样本不平衡时，可以结合分层抽样。</p>来源　方法/交叉验证 · 方法/分层抽样'
        : '<b>比较两种数据划分方式对模型表现的影响。</b><ul><li>两组使用相同的预处理流程，分别做五折交叉验证。</li><li>记录各折 F1，比较均值和标准差。</li></ul><b>还需确认</b><p>固定随机种子，并检查各折的类别占比。</p>'
    }
    summary.onclick = ()=>answer(false)
    wiki.onclick = ()=>answer(true)
    answer(false)
  } else {
    scroll.append(chatIntro())
    const start = tool('创建小记',Plus,true)
    start.dataset.guide = 'note-guide-create'
    const setup = document.createElement('div')
    setup.className = 'yn-setup'
    setup.append('创建专属 Bot 后即可整理笔记。',start)
    foot.prepend(setup)
  }
  header.append(icon(SquarePen),icon(Settings2),icon(PanelLeftClose))
  chat.querySelector('.yn-bar')!.append(icon(Paperclip),icon(ArrowUp))
  return chat
}

function automation(prefs: boolean[]) {
  const shade = document.createElement('div')
  shade.className = 'ng-shade'
  const view = document.createElement('section')
  automationView(view)
  view.querySelector('header strong')!.append(' · 示例')
  view.querySelectorAll('section').forEach(section=>{section.hidden=false})
  const time = view.querySelector('input')!
  time.value = '22:00'
  time.disabled = !prefs[1]
  view.querySelectorAll<HTMLButtonElement>('button[role=switch]').forEach((button,i)=>{
    button.dataset.guide=i?'note-guide-diary':'note-guide-papers'
    button.setAttribute('aria-checked',String(prefs[i]))
    button.onclick = ()=>{
      prefs[i] = !prefs[i]
      button.setAttribute('aria-checked',String(prefs[i]))
      time.disabled = !prefs[1]
    }
  })
  view.querySelector('footer')!.replaceChildren('仅供练习，不会保存或发送任何内容。')
  shade.append(view)
  return shade
}

export function notePractice(panel:HTMLElement):TourPractice {
  const layer = practiceLayer(panel)
  layer.classList.add('ng-practice')
  const prefs = [true,false]
  return {
    show(step) {
      const layout = document.createElement('div')
      layout.className = 'yn-layout'
      layout.dataset.section = ['create','shortcuts','choices','papers','diary'].includes(step)?'chat':
        ['vault','folders','first-note','personal','ideas','register'].includes(step)?'files':'editor'
      layout.append(assistant(step), notebook(step))
      if (step==='papers'||step==='diary') layout.append(automation(prefs))
      layer.replaceChildren(layout)
    },
    dispose:()=>layer.remove(),
  }
}
