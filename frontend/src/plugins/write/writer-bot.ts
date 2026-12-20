import { Check, Copy, Feather, Plug, PlugZap, RefreshCw } from 'lucide'
import { openCreationForm } from '../../shared/bot-creation'
import { api, ask, button, dialog, div, el, icon, link, notify } from './ui'
import type { Harness, Writer } from './writer-options'

export type Live = {connected: boolean; pendingDisconnect: boolean}
export type Status = Live & {
  bots: Writer[]; agents?: Harness[]; hint: string; reason?: string; purpose: string
  creationPending?: boolean; turnControl?: boolean; conversations?: boolean; buildFeedback?: boolean
  messageActions?: boolean; turnRecovery?: boolean; nativeWorkspace?: boolean; previousReply?: boolean
}

// A single Write service owns the Bot and the optional live device for all projects.
const updates = new EventTarget()
let checking: Promise<Status> | undefined

export function detect() {
  return checking ??= api<Status>('/assistant').finally(() => { checking = undefined })
}

export function writerBot(info?: Status) {
  const writers = info?.bots.filter(bot => bot.name === '小编') ?? []
  return writers.length === 1 ? writers[0] : undefined
}

export function canCreate(info: Status) {
  return !!info.creationPending || (!info.bots.some(b => b.name === '小编') &&
    (info.reason === 'missing' || (!info.reason && !info.hint)))
}

export function publishWriter(info: Status) {
  updates.dispatchEvent(new CustomEvent('writer', {detail: info}))
}

export function publishLive(info: Live) {
  updates.dispatchEvent(new CustomEvent('live', {detail: {
    connected: !!info.connected, pendingDisconnect: !!info.pendingDisconnect,
  }}))
}

export function watchWriter(signal: AbortSignal, live: (state: Live) => void, changed?: (info: Status) => void) {
  updates.addEventListener('live', e => live((e as CustomEvent<Live>).detail), {signal})
  if (changed) updates.addEventListener('writer', e => changed((e as CustomEvent<Status>).detail), {signal})
}

export function showPlug(button: HTMLButtonElement, info?: Live) {
  const active = !!(info?.connected || info?.pendingDisconnect)
  button.title = info?.pendingDisconnect ? '重新撤销实时配对' : active ? '断开实时写作' : '连接实时写作'
  button.setAttribute('aria-label', button.title)
  button.setAttribute('aria-pressed', String(active))
  button.classList.toggle('on', active)
  button.replaceChildren(icon(active ? PlugZap : Plug))
}

export async function changeLive(info: Live, cancelled: () => boolean) {
  const enable = !info.connected && !info.pendingDisconnect
  if (enable && !await ask('连接实时写作',null,
    'YY 将为 Write 单独创建一次本机 Orca 运行时配对。该权限包括在本机运行命令，YY 只用来订阅实时回答、工具调用和返回结果。所有项目共用此连接，断开或正常退出时撤销。新配对可能替换未使用的链接。',
    '确认连接')) return
  if (cancelled()) return
  const state = await api<Live>('/assistant/live',{connect:enable})
  publishLive(state)
  return state.pendingDisconnect ? '未能确认撤销，请点击重新撤销或在 Orca 中核对。'
    : state.connected ? '已连接实时写作。' : '已断开实时写作。'
}

export function setupWriter(root: HTMLElement, signal: AbortSignal, purpose: string) {
  return openCreationForm(root, signal, {
    name: '小编', workspace: 'Write', description: '论文写作', icon: Feather, identity: purpose,
    async check() {
      try {
        const info = await detect()
        const found = info.bots.filter(b=>b.name==='小编').length
        return {state:found === 1 ? 'ready' : found ? 'unavailable' : 'missing',
          hint:found > 1 ? '请在 Orca 核对多个同名小编。' : info.hint}
      } catch {
        return {state:'unavailable',hint:'请检查本机 Orca 和 Write 服务。'}
      }
    },
    request: (path, signal, body) => api('/assistant'+path,body,'POST',signal),
    manualLabel: '在 Orca 手动创建',
    manual: manualSetup,
  })

  function manualSetup(purpose: string, signal: AbortSignal) {
    const {d, body, foot, close} = dialog('在 Orca 手动创建小编','ww-small')
    body.append(el('p','','在 Orca 的 Bots 中点击「+」，选择新建 Bot。小编会在 Orca 的项目对话中直接编辑文件并编译，工具权限由 Orca 管理。'))
    for (const [name, value] of [['名称','小编'],['身份',purpose]]) {
      const field = el('pre','',value)
      const copy = button('复制' + name, Copy,async () => {
        await navigator.clipboard.writeText(value)
        copy.replaceChildren(icon(Check))
      })
      body.append(div('ww-row',el('strong','ww-grow',name),copy), field)
    }
    foot.append(link('打开 Orca','http://127.0.0.1:6768/web-index.html'),button('重新检测',RefreshCw,async () => {
      const info = await detect()
      if (writerBot(info)) d.close('found')
      else notify(info.hint || '请在 Orca 中确认唯一的小编。')
    },true,'primary'))
    signal.addEventListener('abort',close,{once:true})
    return new Promise<boolean>(resolve => d.addEventListener('close',()=>{
      signal.removeEventListener('abort',close)
      resolve(d.returnValue==='found')
    }, {once:true}))
  }

}
