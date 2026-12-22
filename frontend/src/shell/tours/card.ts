import type { AvailablePlugin } from '../../plugins/contract'
import type { TourStep } from '../../shared/tour'
import type { Scene } from './workflow'
import illustration from './welcome.svg?url'
import logo from '../../assets/yy-logo.png'

export function element<K extends keyof HTMLElementTagNameMap>(tag:K, text = '', className = '') {
  const el = document.createElement(tag)
  if (text) el.textContent = text
  if (className) el.className = className
  return el
}

export function button(text:string, click:()=>void, style='') {
  const control = element('button',text,style)
  control.type = 'button'
  control.onclick = click
  return control
}

export function pluginIcon(plugin:AvailablePlugin) {
  const icon = element('img')
  icon.alt = ''
  icon.src = plugin.icon
  return icon
}

interface Options {
  step:TourStep; index:number; count:number; name:string; panel:HTMLElement
  scene?:Scene; special?:'welcome'|'choose'; plugins:AvailablePlugin[]
  next:()=>void; previous:()=>void; pause:()=>void; skip:()=>void
  pick:(id:string)=>void; workflow:()=>void
}

function pluginChoices(options:Options) {
  const choices = element('div','','yt-choices')
  for (const plugin of options.plugins) {
    const row = button('',()=>options.pick(plugin.id))
    row.append(pluginIcon(plugin),element('strong',plugin.name),
      element('span',plugin.guide?.description || '打开工作区'))
    choices.append(row)
  }
  return choices
}

function sceneView(scene:Scene) {
  const view = element('div','','yt-example')
  const label = element('div','','yt-caption')
  label.append(element('strong',scene.module),element('span',scene.caption))
  view.append(label,element('div',scene.example,'yt-preview'))
  return view
}

export function tourCard(o: Options) {
  const {step,index,count,special,scene} = o
  const card = element('section','','yy-tour-card')
  card.setAttribute('role','dialog')
  card.setAttribute('aria-label','入门引导')
  card.setAttribute('aria-describedby','yt-instructions')
  card.dataset.step = step.id
  card.tabIndex = -1
  const welcome = special === 'welcome'
  card.classList.toggle('yt-large',!!special || !!scene)
  const close = button('×',o.pause,'yt-close')
  close.setAttribute('aria-label','关闭引导')
  close.title = '保留进度，可从「设置 → 入门指南」继续'
  const header = element('div','','yt-top')
  header.title = '拖动引导窗口'
  if (!welcome) {
    header.append(element('strong',o.name), element('span',(index+1)+' / '+count))
  }
  header.append(close)
  const main = element('div','','yt-main')
  if (welcome) {
    const hero = element('img','','yt-hero')
    hero.src = illustration
    hero.alt = ''
    const mark = element('img')
    mark.src = logo
    mark.alt = ''
    const title = element('h2',step.title)
    title.prepend(mark)
    main.append(hero,title)
    card.classList.add('yt-welcome')
  } else main.append(element('h2',step.title))
  const text = element('p',step.body)
  text.id = 'yt-instructions'
  main.append(text)
  if (special) main.append(pluginChoices(o))
  if (special === 'choose') main.append(button('体验完整科研流程  →',o.workflow,'yt-story-link'))
  if (scene) main.append(sceneView(scene),element('small','离线演示 · 不调用模型，不写入真实资料'))
  if (step.diagram?.length) {
    const path = element('div','','yt-diagram')
    for (const [i,label] of step.diagram.entries()) {
      if (i) path.append(element('span','→'))
      path.append(element('strong',label))
    }
    main.append(path)
  }
  const footer = element('footer')
  const skip = button(welcome?'跳过全部引导':'跳过引导',o.skip,'yt-quiet')
  skip.title = welcome ? '以后可从设置重新开启自动引导' : '跳过本组引导'
  footer.append(skip)
  const actions = element('div','','yt-actions')
  if (welcome) {
    const dots = element('div','','yt-dots')
    dots.setAttribute('aria-label','第 1 步，共 '+count+' 步')
    for (let n=0;n<count;n++) dots.append(element('i'))
    footer.append(dots)
  }
  if (index) actions.append(button('上一步',o.previous))
  const last = index === count-1
  const primary = last ? '完成引导' : welcome ? '开始体验' : step.next || '下一步'
  const advance = button(primary,o.next,step.action || special==='choose' ? 'yt-quiet' : 'yt-primary')
  if (welcome) {
    advance.setAttribute('aria-label',primary)
    advance.classList.add('yt-forward')
  }
  actions.append(advance)
  if (step.action) {
    const action = step.action
    const message = element('p','','yt-error')
    message.setAttribute('role','status')
    main.append(message)
    const run = button(action.label,async()=>{
      run.disabled = true
      message.textContent = ''
      try {
        await action.run(o.panel)
        if (card.isConnected && !action.stay) o.next()
        else run.disabled = false
      } catch (error) {
        message.textContent = error instanceof Error ? error.message : '暂时无法打开，请稍后再试。'
        main.scrollTop = main.scrollHeight
        run.disabled = false
      }
    },'yt-primary')
    actions.append(run)
  }
  footer.append(actions)
  card.append(header,main,footer)
  // Clicking the coachmark must not dismiss a plugin's open chooser under it.
  card.addEventListener('pointerdown',event=>event.stopPropagation())
  // Do not collapse a PDF selection or take focus out of a working editor.
  card.addEventListener('mousedown',event=>{
    if ((event.target as HTMLElement).closest('button')) event.preventDefault()
  })
  return card
}
