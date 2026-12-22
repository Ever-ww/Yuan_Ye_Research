import { ArrowDownToLine, ArrowLeft, ArrowUp, BookOpen, Bot, CloudDownload, Compass, FolderTree,
  GitBranch, Globe, Import, Languages, PanelLeftClose, Plus, Search, X } from 'lucide'
import { practiceLayer, type TourPractice } from '../../shared/tour'
import { skillRights } from '../../shared/skill-rights'
import { tool } from '../../shared/bot-tools'
import { sorts, type Detail, type Installed, type Skill } from './api'
import { card } from './cards'
import { memberList } from './collection'
import { packageHeader, renderMarkdown } from './detail'
import { filesOf, reviewBatch } from './importer'
import { bindingControls } from './library'
import { box, btn, choice, el, icon, input } from './ui'
import '../../shared/side-chat.css'
import './chat.css'
import './practice.css'

// Only static teaching material enters the practice views. In particular the
// download picker receives an in-memory reader, never a live import session.
const members:Installed[] = [
  ['line-plot','用不同线型对比多组实验曲线。'],
  ['error-bars','根据重复实验记录绘制误差棒。'],
  ['heatmap','将参数与指标的关系绘制成热力图。'],
  ['export-pdf','嵌入字体，导出双栏论文所需的矢量 PDF。'],
].map(([name,description])=>({
  name, path:'skills/'+name+'/SKILL.md', origin:'YY-Example/FigureKit', branch:'main', version:'示例',
  files:name==='line-plot'?['SKILL.md','scripts/plot.py']:['SKILL.md'],
  text:['---','name: '+name,'description: '+description,'---','',description,
    name==='line-plot'?'\n1. 检查 CSV 的列名、单位和缺失值。\n2. 确认输入文件和输出目录。\n3. 运行 scripts/plot.py 并保留原始数据。':''].join('\n'),
  warnings:[], consumers:[], noteEnabled:false, license:'MIT',
}))
const script = [
  '# 示例脚本 · 仅供预览','import pandas as pd','import matplotlib.pyplot as plt','',
  'data = pd.read_csv("metrics.csv")','plt.plot(data["step"], data["accuracy"])','plt.savefig("curve.pdf")',
].join('\n')
const sampleFiles = (item:Installed) =>
  filesOf(item,async()=>({text:script,binary:false,size:script.length}))

function pack(name:string,category:string,description:string,skillCount:number,stars:number):Skill {
  return {name,id:name,path:'SKILL.md',repo:'YY-Example/'+name,category,description,repoDescription:description,
    topics:['research','academic','science'],url:'',branch:'main',skillCount,stars,license:'MIT'}
}
const figures = [
  pack('FigureKit','科研绘图','用 Python 绘制折线图、误差棒和热力图，导出论文所需的矢量 PDF。',4,12670),
  pack('TikZ-Sketches','LaTeX 排版','把实验流程和模型结构画成可编辑的 TikZ 矢量图。',6,8231),
  pack('StatsCanvas','统计分析','计算多次实验的置信区间，绘制分组柱状图和分布图。',3,6103),
  pack('Color-Check','科研绘图','检查科研绘图的色彩对比、灰度打印效果和色觉友好性。',2,3738),
  pack('Table-to-Plot','数据分析','从表格提取数值，用统一坐标轴对比多组实验结果。',5,2955),
  pack('Plot-Review','同行评审','核查图例、单位、文字尺寸和误差范围。',3,1657),
]
const packages = [...figures,pack('ReviewKit','文献检索','按研究问题准备检索词和筛选标准。',8,18982),
  pack('Survey-Outline','论文写作','从文献笔记生成有出处的综述提纲。',3,4934)]
const data:Detail = {
  ...figures[0],files:[],text:'',readmePath:'README.md',
  readme:[
    '# FigureKit','Create publication-ready figures from local experiment data.','## 四个独立的绘图技能',
    '| Skill | 用途 | 输出 |\n|---|---|---|\n|line-plot|比较多组实验曲线|折线图|\n|error-bars|标注不确定性|误差棒|\n|heatmap|对比参数与指标|热力图|\n|export-pdf|适配论文版面|矢量 PDF|',
    '## 使用前准备','使用本地 CSV 数据，在 Python 环境中安装 Matplotlib 和 pandas。','## 许可说明','请阅读仓库的 LICENSE 文件。',
  ].join('\n\n'),
}

const noop = () => {}
function demo<T extends HTMLElement>(id:string, node:T) {
  node.dataset.guide='skills-demo-'+id
  return node
}
const badge = ()=>el('span','sk-badge','示例')
function board(step:string, pane:HTMLElement) {
  const local = step==='enable'
  const discover = btn('发现',noop,undefined,'sk-tab')
  const downloaded = demo('library',btn('已下载',noop,undefined,'sk-tab'))
  discover.setAttribute('aria-pressed',String(!local))
  downloaded.setAttribute('aria-pressed',String(local))
  const bot = demo('assistant',btn('小技找技能',noop,Bot,'primary sk-toggle'))
  const sync = demo('index',btn('同步公共索引',noop,CloudDownload,'plain',true))
  const title = el('h1','','科研 Skill 广场')
  title.append(badge())
  const top = box('sk-row sk-top',title,discover,downloaded,box('sk-fill'),
    box('sk-row sk-sync',el('span','sk-muted','公共索引 · 1,628 项技能'),sync),bot)
  const search = demo('search',input('搜索技能名称、用途或 GitHub 仓库',step==='index'||local?'':'科研绘图','search'))
  const controls = box('sk-row sk-controls',box('sk-row sk-search',icon(Search,18),search))
  const section = box('sk-scroll',controls)
  pane.append(top,section)
  if (local) {
    section.append(installed())
    return
  }
  if (search.value) controls.append(btn('搜索 GitHub',noop,GitBranch))
  controls.append(choice('排序',sorts,search.value?'relevance':'research'),btn('导入',noop,Import))
  const filters = box('sk-row sk-filters',...['全部','文献检索','论文写作','科研绘图','数据分析','同行评审','更多分类'].map(
    (label,i)=>btn(label,noop,undefined,i?'plain':'plain active')))
  const sources = box('sk-row sk-sources',icon(GitBranch),'GitHub 主题',
    ...data.topics.map(t=>btn(t,noop,undefined,'sk-chip')),btn('管理主题',noop,Plus,'',true),
    box('sk-row sk-source-actions',demo('github',btn('补充采集',noop,GitBranch,'plain'))))
  const heading = el('h2')
  const grid = box('sk-grid')
  section.append(filters,sources,box('sk-row sk-packages',heading),grid)
  function render() {
    const q = search.value.toLowerCase().trim()
    const items = !q ? packages : q==='科研绘图' ? figures :
      packages.filter(item=>[item.name,item.category,item.description].join(' ').toLowerCase().includes(q))
    heading.textContent = (q?'匹配的技能包':'全部技能包')+' · '+items.length
    grid.replaceChildren(...items.map(item=>{
      const tile = card(item,0,noop,noop,[q].filter(Boolean),false,false)
      if (item===figures[0]) demo('package',tile.querySelector<HTMLButtonElement>('.sk-card-foot .blue')!)
      // Repository names and their license links are illustrative, never live.
      tile.querySelectorAll('a').forEach(a=>a.removeAttribute('href'))
      return tile
    }))
  }
  render()
  if (step==='search') {
    search.oninput=render
    search.onkeydown=e=>{
      if (e.key==='Enter' && !e.isComposing)
        search.dispatchEvent(new CustomEvent('skills:practice-search',{bubbles:true}))
    }
  } else search.readOnly=true
}

function question() {
  const text = demo('question',el('textarea'))
  text.setAttribute('aria-label','给小技发消息')
  text.value='我想用 Python 离线绘制实验折线图，导出适合双栏论文的矢量 PDF，推荐哪些技能？'
  text.rows=3
  const name = box('yn-name','小技',badge())
  const close = tool('收起小技',PanelLeftClose)
  close.onclick=()=>close.dispatchEvent(new CustomEvent('skills:practice-collapse',{bubbles:true}))
  const header = box('yn-head',icon(Bot,21),name,box('sk-fill'),close)
  const intro = box('yn-intro',icon(Compass,62),el('strong','','想找什么科研技能？'),
    el('p','','描述任务和使用条件，小技会查找候选技能，比较依赖并给出推荐理由。'))
  const shortcuts = box('yn-shortcuts',tool('搜索 GitHub',GitBranch,true),tool('联网搜索',Globe,true))
  const send = tool('发送',ArrowUp)
  send.disabled=true
  const compose = box('yn-compose',text,box('yn-bar',el('small','sk-grow sk-muted','示例提问，不会发送'),send))
  return box('yn-chat ys-chat',header,box('yn-scroll',intro),box('yn-foot',shortcuts,compose))
}

function detail(step:string,pane:HTMLElement,signal:AbortSignal) {
  const download = demo('download',btn('选择下载',noop))
  const head = box('sk-row sk-top',btn('科研 Skill 广场',noop,ArrowLeft,'plain'),el('strong','sk-crumb',data.name),
    badge(),box('sk-fill'),box('sk-row sk-downloads',download,btn('下载全部',noop,ArrowDownToLine,'primary')))
  const tabs = box('sk-row sk-doc-tools')
  const content = box('sk-detail',packageHeader(data),tabs)
  pane.append(head,content)
  const showList = step==='download'||step==='select'||step==='review'
  const readme = btn('README.md',noop,BookOpen,'plain')
  const list = demo('members',btn('技能清单 · '+members.length,noop,FolderTree,'plain'))
  readme.setAttribute('aria-pressed',String(!showList))
  list.setAttribute('aria-pressed',String(showList))
  tabs.append(readme,list,box('sk-fill'))
  if (showList) {
    const entries = members.map(item=>({...item,id:item.name,description:item.text,category:'科研绘图'}))
    const items = memberList(data,entries,signal,noop,entry=>sampleFiles(members.find(m=>m.name===entry.name)!))
    content.append(items)
    items.querySelector<HTMLButtonElement>('.sk-member-name')!.click()
    content.querySelector<HTMLDetailsElement>('.yy-skill-rights')!.open=true
    return
  }
  const {content:article,toc}=renderMarkdown(data)
  const line = article.querySelector('p')!
  const translation = el('span','sk-match','用本地实验数据制作适合发表的图表。')
  translation.hidden=true
  line.append(translation)
  const translate = demo('translation',btn('全文翻译',()=>{translation.hidden=!translation.hidden},Languages))
  tabs.append(choice('目标语言',{zh:'简体中文'}),translate)
  content.append(box('sk-reader',article,toc))
}

async function selection(pane:HTMLElement,signal:AbortSignal,review:boolean) {
  for (const node of pane.children) if (node instanceof HTMLElement) node.inert=true
  const detail = box('sk-preview')
  const status = el('span','sk-grow sk-muted')
  const submit = btn('确认下载',noop,undefined,'primary')
  submit.disabled=true
  const modal = box('sk-dialog sk-demo-dialog',
    box('sk-row sk-dialog-head',el('h2','sk-grow','导入技能'),badge(),icon(X)))
  modal.setAttribute('role','group')
  modal.setAttribute('aria-label','导入技能示例')
  const body = box('sk-dialog-body')
  modal.append(body,box('sk-row sk-dialog-foot',status,submit))
  pane.append(box('sk-demo-shade',modal))
  function preview(item:Installed) {
    const inspect=demo('review',el('button','yy-review-trigger','让小技审查'))
    const result=el('div','sk-notice')
    result.setAttribute('role','status')
    inspect.disabled=!review
    inspect.onclick=()=>{ result.textContent='示例审查结果提醒你确认 CSV 可供读取，输出目录没有需要保留的同名 PDF。未调用模型。' }
    const files=sampleFiles(item)
    if (review) {
      const field=files.querySelector('select')!
      field.value='scripts/plot.py'
      field.dispatchEvent(new Event('change'))
      field.disabled=true
    }
    detail.replaceChildren(box('sk-row',el('strong','sk-grow',item.name),inspect),result,skillRights(item),files)
    detail.querySelectorAll('a').forEach(a=>a.removeAttribute('href'))
  }
  const picker=reviewBatch({token:'',items:members},members[0].path,[members[3].path],signal,detail,preview,
    text=>{status.textContent=text},async paths=>({items:members.filter(m=>paths.includes(m.path)),errors:[]}))
  body.append(...picker.content)
  const candidates=body.querySelector<HTMLElement>('.sk-candidates')!
  const controls = body.querySelector<HTMLElement>('.sk-pick-controls')!
  const picks = demo('select',box('sk-demo-picks',controls))
  candidates.before(picks)
  picks.append(candidates)
  picks.inert=review
  await picker.start()
}

function installed() {
  const pack=box('sk-installed-pack')
  const title=box('sk-row sk-packages')
  title.append(el('strong','',data.repo),'2 项技能')
  pack.append(title)
  for (const item of [members[0],members[3]]) {
    const feedback=el('div','sk-muted sk-demo-feedback')
    feedback.setAttribute('role','status')
    const controls=bindingControls(item,
      ()=>{ feedback.textContent='实际使用时在这里选择一个 Write 项目。' },
      ()=>{ feedback.textContent='实际使用时需核对 Orca 工作区和技能目录。' },
      (_consumer,bot,on,toggle)=>{
        toggle.checked=on
        feedback.textContent='示例中已为'+bot+(on?'勾选':'取消')+'，不会修改真实配置。'
      })
    if (item===members[0]) demo('enable',controls)
    const content=box('sk-grow',el('strong','',item.name),el('div','sk-muted',item.path),controls,feedback)
    pack.append(box('sk-row sk-installed-item',content,btn('查看',noop)))
  }
  return box('sk-installed',el('p','sk-muted','新下载的技能默认关闭。按 Bot、Write 项目或 Orca 工作区分别启用。'),pack)
}

export function practice(panel:HTMLElement):TourPractice {
  const layer=practiceLayer(panel)
  layer.classList.add('sk-demo')
  return {
    async show(step,signal) {
      const pane=box('sk-board')
      const layout=box('sk-layout',pane)
      layer.replaceChildren(layout)
      if (['translation','members','download','select','review'].includes(step)) {
        detail(step,pane,signal)
        if (step==='select'||step==='review') await selection(pane,signal,step==='review')
      } else {
        board(step,pane)
        if (step==='question') {
          layout.classList.add('sk-open')
          layout.prepend(question())
        }
      }
      layer.querySelectorAll('a').forEach(a=>a.removeAttribute('href'))
      for (const button of layer.querySelectorAll('button')) {
        if (button.dataset.guide==='skills-demo-'+step ||
            button.closest('.sk-demo-dialog,.sk-bindings,.sk-toc,.yn-head') ||
            button.matches('.sk-member-name')) continue
        button.inert=true
      }
    },
    dispose:()=>layer.remove(),
  }
}
