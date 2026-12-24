import { Check, Copy, Feather, Plug, PlugZap, RefreshCw } from 'lucide'
import { openCreationForm } from '../../shared/bot-creation'
import type { BotStatus } from '../../shared/orca'
import { api, ask, button, dialog, div, el, icon, link } from './ui'
import type { Harness, Writer } from './writer-options'

export type Live = {connected: boolean; pendingDisconnect: boolean}
type Inventory = Live & {
  bots: Writer[]; agents?: Harness[]; hint: string; purpose: string; creationPending?: boolean
  reason?: '' | 'missing' | 'paused' | 'disabled' | 'ambiguous' | 'unavailable' | 'failed'
}
export type Status = Omit<Inventory, 'bots' | 'reason'> & BotStatus & {bot?: Writer; label: string}

// A single Write service owns the Bot and the optional live device for all projects.
const updates = new EventTarget()
let live: Live = {connected: false, pendingDisconnect: false}
let checking: Promise<Status> | undefined

export function detect() {
  return checking ??= readStatus().finally(() => { checking = undefined })
}

async function readStatus(): Promise<Status> {
  const failure = '无法检测小编，请检查本机 Orca 和 Write 服务后重新检测。'
  try {
    const {bots, reason, ...info} = await api<Inventory>('/assistant')
    const writers = bots.filter(bot => bot.name === '小编')
    if (writers.length === 1 && !reason)
      return {...info, state: 'ready', bot: writers[0], label: 'Orca 原生 Bot'}
    if (!writers.length && reason === 'missing') {
      if (info.creationPending) return {...info, state: 'unavailable', label: '待撤销配对',
        hint: '请先撤销上次创建时的临时配对，再重新检测小编。'}
      return {...info, state: 'missing', label: '未创建', hint: info.hint || '请先在本机 Orca 创建小编。'}
    }
    if (writers.length > 1) return {...info, state: 'unavailable', label: '小编重名',
      hint: '请在 Orca 中只保留一个名为「小编」的本机 Bot，再重新检测。'}
    const labels = { paused: '已暂停', disabled: 'Bot 已停用', ambiguous: '小编重名', unavailable: '暂不可用', failed: '检测失败' }
    if (reason && reason !== 'missing' && Object.hasOwn(labels, reason))
      return {...info, state: 'unavailable', label: labels[reason], hint: info.hint || failure}
    return {...info, state: 'unavailable', label: labels.failed, hint: failure}
  } catch {
    return {...live, state: 'unavailable', label: '检测失败', hint: failure, purpose: ''}
  }
}

export function publishWriter(info: Status) {
  updates.dispatchEvent(new CustomEvent('writer', {detail: info}))
}

export function publishLive(info: Live) {
  live = {connected: !!info.connected, pendingDisconnect: !!info.pendingDisconnect}
  updates.dispatchEvent(new CustomEvent('live', {detail: live}))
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
    check: detect,
    request: (path, signal, body) => api('/assistant'+path,body,'POST',signal),
    manualLabel: '在 Orca 手动创建',
    manual: manualSetup,
  })

  function manualSetup(purpose: string, signal: AbortSignal) {
    const {d, body, foot, close} = dialog('在 Orca 手动创建小编','ww-small')
    const instructions = div('')
    const feedback = el('p')
    feedback.setAttribute('role', 'status')
    body.append(instructions, feedback)
    instructions.append(el('p','','在 Orca 的 Bots 中点击「+」，选择新建 Bot。小编会在 Orca 的项目对话中直接编辑文件并编译，工具权限由 Orca 管理。'))
    for (const [name, value] of [['名称','小编'],['身份',purpose]]) {
      const field = el('pre','',value)
      const copy = button('复制' + name, Copy,async () => {
        await navigator.clipboard.writeText(value)
        copy.replaceChildren(icon(Check))
      })
      instructions.append(div('ww-row',el('strong','ww-grow',name),copy), field)
    }
    foot.append(link('打开 Orca','http://127.0.0.1:6768/web-index.html'),button('重新检测',RefreshCw,async () => {
      const info = await detect()
      if (info.state === 'ready') d.close('found')
      else {
        instructions.hidden = info.state !== 'missing'
        feedback.textContent = info.hint
      }
    },true,'primary'))
    signal.addEventListener('abort',close,{once:true})
    return new Promise<boolean>(resolve => d.addEventListener('close',()=>{
      signal.removeEventListener('abort',close)
      resolve(d.returnValue==='found')
    }, {once:true}))
  }

}
