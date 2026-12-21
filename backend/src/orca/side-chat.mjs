import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { verifiedOrcaTarget } from './windows.mjs'
import { traceRpc } from '../yy/diagnostics.mjs'

// Vite bundles the host config as ESM. Keep the CLI's own CommonJS loader
// intact so it can load the locally installed Orca runtime after verification.
const require = createRequire(import.meta.url)
const { runtime, submit, confirmChat, configureChat } = require('./bot.cjs')
const { PromptCards } = require('./orca-prompts.cjs')
const { observeProject } = require('./project-observer.cjs')
const { reconcileSwitch, submitSwitch } = require('./orca-switch.cjs')
const { sessionCommands } = require('./orca-commands.cjs')

const { TurnControl, recoverSteer } = require('./orca-steer.cjs')

const valid = value => typeof value === 'string' && value.trim() && value.length <= 512 && !/[\0-\x1f]/.test(value)

async function localOrca(name, service) {
  const { launcher } = await verifiedOrcaTarget()
  const transport = runtime(launcher, name)
  transport.call = traceRpc(service, transport.call.bind(transport))
  return transport
}

// A side chat always belongs to one local Bot. Harness choices are
// scoped to this chat and never change the Bot identity or its permissions.
async function localBot(name, { call }) {
  const { bots, botsEnabled } = await call('bots.list')
  if (botsEnabled !== true) throw Error('paused')
  const local = bots.filter(b => b.name === name && b.hostId === 'local')
  if (!local.length) throw Error('missing')
  if (local.length > 1) throw Error('ambiguous')
  const [bot] = local
  if (bot.paused) throw Error('paused')
  if (!valid(bot.id)) throw Error('unavailable')
  return bot
}

async function preferences(name, { call }) {
  const bot = await localBot(name, { call })
  const [installed, launch, choices] = await Promise.all([
    call('preflight.installedAgents', {}),
    call('settings.getAgentLaunch'), call('bots.agentChoices', {}),
  ])
  const { id, agent } = bot
  const enabled = new Map()
  for (const { agent: key, unavailable } of choices.newChatAgents) {
    if (!valid(key) || !/^[\w.-]{1,64}$/.test(key) || unavailable || choices.unavailable?.[key] ||
        !installed.agents.includes(key) || installed.settings?.disabledTuiAgents?.includes(key) ||
        launch.settings.disabledTuiAgents?.includes(key)) continue
    // Like Orca's botOnAgent, other harnesses use their own launch defaults.
    const saved = launch.settings.agentChoices?.defaults?.[key]
    const config = key === agent ? bot.launch : undefined
    const model = config?.model ?? saved?.model
    const effort = config?.options?.effort ?? (model === saved?.model ? saved?.options?.effort : undefined)
    if (model != null && !valid(model)) continue
    enabled.set(key, { agent: key, ...(model && { model }), ...(valid(effort) && { effort }) })
  }
  if (!valid(id) || !enabled.has(agent)) throw Error('unavailable')
  return { bot, botId: id, enabled, defaults: enabled.get(agent) }
}

async function harnesses(transport, { enabled, defaults }) {
  const { agents } = await transport.creationOptions()
  const rows = agents.filter(item => enabled.has(item.id)).map(({ id, models }) => ({
    id, models: models.map(({ id, label, efforts }) =>
      ({ id, label, efforts: efforts.map(({ id, label }) => ({ id, label })) })),
  }))
  if (!rows.some(row => row.id === defaults.agent)) rows.unshift({ id: defaults.agent, models: [] })
  return rows.map(row => {
    const { model, effort } = enabled.get(row.id)
    return { ...row, ...(model && { model }), ...(effort && { effort }) }
  })
}

async function catalog(name, transport, initialize) {
  try {
    const info = await preferences(name, transport)
    const [agents, extra] = await Promise.all([
      harnesses(transport, info), initialize?.({ transport, bot: info.bot }, true),
    ])
    const { models } = agents.find(row => row.id === info.defaults.agent)
    return { state: 'ready', hint: '', ...info.defaults, models, agents, ...extra }
  } catch (error) {
    if (error.message === 'missing') return { state: 'missing', hint: '请先创建「' + name + '」Bot。', models: [], agents: [] }
    const hint = error.message === 'ambiguous' ? '本机有多个叫「' + name + '」的 Bot，请在 Orca 中保留唯一名称。'
      : error.message === 'paused' ? '请在 Orca 中启用 Bot 和「' + name + '」。'
        : '请检查本机 Orca 和' + name + '的智能体设置。'
    return { state: 'unavailable', hint, models: [], agents: [] }
  }
}

// bots.session.start has no cwd override. Plugin context is in the server-built
// instruction. Verify the native side chat again before every approval.
async function confirmSideChat(name, call, botId, sessionId) {
  const { bot, chats } = await call('bots.chats', { botId })
  if (bot !== name || !chats.some(row => row.id === sessionId && row.home === false && row.closed === false))
    throw Error('context')
}

async function commands(name, transport, conversation, { agent, command, instructions }) {
  const bot = await localBot(name, transport)
  if (conversation.chat) {
    if (conversation.botId !== bot.id || conversation.agent !== bot.agent) throw Error('changed')
    await confirmSideChat(name, transport.call, bot.id, conversation.chat.id)
  }
  return sessionCommands(transport, conversation.chat, agent || bot.agent, command, instructions,
    chat => { conversation.chat = chat })
}

async function choose(transport, info, requested = {}) {
  if (Object.keys(requested).some(key => !['agent', 'model', 'effort'].includes(key) || !valid(requested[key])))
    throw Error('selection')
  const agent = requested.agent ?? info.defaults.agent
  const defaults = info.enabled.get(agent)
  if (!defaults) throw Error('selection')
  const model = requested.model ?? defaults.model
  const inherited = model === defaults.model
  const effort = requested.effort ?? (inherited ? defaults.effort : undefined)
  const override = !inherited || (requested.effort && requested.effort !== defaults.effort)
  if (agent !== info.defaults.agent || override) {
    const harness = (await harnesses(transport, info)).find(row => row.id === agent)
    const offered = harness?.models.find(row => row.id === model)
    if (!harness || (override && (!offered || (effort && !offered.efforts.some(row => row.id === effort)))))
      throw Error('selection')
  }
  return { agent, model, effort }
}

function withDefaults(conversation, desired, models) {
  const original = conversation.originals?.get(desired.agent)
  const model = desired.model ?? original?.model
  const effort = desired.effort ?? (model === original?.model ? original?.effort : undefined)
    ?? models?.find(row => row.id === model)?.defaultEffort
  return { agent: desired.agent, model, effort }
}

async function applySelection(transport, conversation, desired, signal) {
  const { id } = conversation.chat
  const initial = await transport.call('agentSession.options', { sessionId: id })
  // Capture Orca's implicit model and effort before a per-chat pick replaces
  // them. Returning to "follow Bot" must not leave the last override in place.
  conversation.originals ??= new Map()
  if (!conversation.originals.has(desired.agent)) {
    // After a handoff the current options can already be user overrides.
    // Never record them as defaults or carry them into another harness.
    const picked = conversation.selection
    const model = (!picked?.model ? initial.current?.model : undefined)
      ?? initial.models?.find(row => row.isDefault)?.id
    const effort = model === initial.current?.model && !picked?.effort ? initial.current?.effort : undefined
    conversation.originals.set(desired.agent, { model, effort })
  }
  const selection = withDefaults(conversation, desired, initial.models)
  const { model, effort } = selection
  const matches = current => (!model || current?.model === model) && (!effort || current?.effort === effort)
  let { current } = initial
  if (!matches(current)) {
    // Never mutate options in a different or still-running turn. submit()
    // rechecks the same native history immediately before it dispatches.
    const previous = await confirmChat(transport.call, conversation.chat, true)
    if (previous) conversation.chat = { id, lastTurn: previous.lastTurn }
    await configureChat(transport, id, selection, signal, initial)
    current = (await transport.call('agentSession.options', { sessionId: id })).current
    if (!matches(current)) throw Error('selection')
  }
  // If this host cannot name the original default, don't pretend an old
  // user override was reset. A fresh chat can inherit it from Orca again.
  for (const key of ['model', 'effort']) {
    if (!selection[key] && conversation.selection?.[key] && current?.[key] === conversation.selection[key])
      throw Error('selection')
  }
  conversation.selection = selection
  // Keep an implicit provider default implicit when the browser reconnects.
  // Its runtime model ID is not necessarily in the selectable catalog.
  conversation.preference = desired
  return selection
}

// Obtain incremental text from the native turn journal using the local CLI
// transport. No browser pairing, extra device, or long-lived credential.
function journalSubscription(call, expectedId) {
  return async (_, sessionId, accept, signal) => {
    if (sessionId !== expectedId) return
    while (!signal.aborted) {
      const { page } = await call('agentSession.history', { sessionId, direction: 'tail', limit: 100 },
        { timeoutMs: 2500 })
      if (!page || signal.aborted) return
      accept({ type: 'snapshot', sessionId, page })
      await delay(350, undefined, { signal })
    }
  }
}

// One turn. The server owns the session ID and previous-turn digest.
// The only browser-provided approval identifiers are opaque PromptCards aliases.
async function turn(name, transport, data, conversation, prompt, job) {
  const { signal, send, live = true } = job
  const info = await preferences(name, transport)
  const { botId, defaults } = info
  if (conversation.chat && (botId !== conversation.botId || defaults.agent !== conversation.agent))
    throw Error('changed')
  const desired = await choose(transport, info, job.selection)
  signal.throwIfAborted()
  if (!conversation.chat) {
    await job.initialize?.({ transport, bot: info.bot })
    signal.throwIfAborted()
    const { sessionId: id } = await transport.call('bots.session.start', {
      botId, ...(desired.agent !== defaults.agent && { agent: desired.agent }),
    })
    if (!valid(id)) throw Error('context')
    conversation.botId = botId
    conversation.agent = defaults.agent
    conversation.startAgent = desired.agent
    conversation.chat = { id }
  }
  const { id } = conversation.chat
  const verifySession = () => confirmSideChat(name, transport.call, botId, id)
  const [snapshot] = await Promise.all([transport.call('agent.read', { id, limit: 1 }), verifySession()])
  const expected = conversation.selection?.agent ?? conversation.startAgent
  if (snapshot.agent !== expected || (snapshot.orcaSessionId && snapshot.orcaSessionId !== id))
    throw Error('context')
  signal.throwIfAborted()

  const checkpoint = chat => { conversation.chat = chat }
  let reply
  const control = job.steerable ? new TurnControl(transport, signal, frame => {
    if ('ready' in frame) send({ type: 'steer', ready: frame.ready })
    if (frame.dispatching) send({ type: 'status', text: name + '正在处理…' })
    if (frame.id && frame.status) reply?.(frame.status)
  }, checkpoint) : {
    emit() { send({ type: 'status', text: name + '正在处理…' }) },
    open(receipt, text) {
      cards.open(receipt, text, async () => (await channel.call('agentSession.history',
        { sessionId: id, direction: 'tail', limit: 100 })).page)
    },
    blocked: (reason, page) => cards.observe(reason, page),
    close() { cards.closed = true },
    stop() {}, // submit uses the native, receipt-scoped cancellation path
    verifiedReply() {}, // no shared/steered turns
  }
  const channel = observeProject(transport, signal, control)
  if (live) {
    channel.subscribe = journalSubscription(transport.call, id)
    channel.projectTool = job.reportTool
  }
  const cards = new PromptCards(channel, data, id, signal, ({ blockedOn, prompt }) => {
    send({ type: 'prompt', prompt: prompt ?? null })
    send({ type: 'status', text: !blockedOn ? name + '正在处理…' : prompt
      ? '等待你的确认' : '请在 Orca 的' + name + '对话中处理待确认事项。' })
  }, verifySession)
  control.prompts = cards
  if (job.steerable) {
    control.transport = channel
    // Serialize approvals and Steer, bind to the exact side chat on each
    // request. The browser never supplies native IDs or operation fields.
    const dispatch = async body => {
      if (reply || signal.aborted || control.uncertain) return 'inactive'
      const pending = Promise.withResolvers()
      reply = pending.resolve
      try {
        await verifySession()
        if (signal.aborted || control.prompts.closed) return 'inactive'
        control.command({ ...body, id: 1 })
        return await pending.promise
      } catch { return 'unknown' }
      finally { reply = undefined }
    }
    job.answer = body => body.promptId ? dispatch(body) : 'inactive'
    job.steer = instruction => cards.active ? 'inactive' : dispatch({ instruction })
    if (conversation.chat.requestId?.startsWith('steer:'))
      await recoverSteer(channel, conversation.chat, checkpoint)
  } else job.answer = async body => {
    const command = { ...body, id: 1 }
    const status = await cards.answer(command)
    cards.acknowledged(command, status)
    return status
  }
  const emit = live ? text => send({ type: 'delta', text }) : undefined
  await reconcileSwitch(channel, conversation.chat, checkpoint)
  signal.throwIfAborted()
  let result
  const sameAgent = desired.agent === snapshot.agent
  if (job.textOnly && (!sameAgent || job.images?.length || job.commandText)) throw Error('selection')
  if (!sameAgent || job.images?.length) {
    const last = await confirmChat(channel.call, conversation.chat, true)
    const previous = last ? { id, lastTurn: last.lastTurn } : null
    const selection = sameAgent ? await applySelection(channel, conversation, desired, signal)
      : withDefaults(conversation, desired)
    await job.beforeSubmit?.()
    result = await submitSwitch(channel, {
      id, prompt: job.commandText || prompt, previous, selection, live, signal, emit, control, blocked: control.blocked,
      ...(job.images?.length && { images: job.images, sameAgent }),
      checkpoint(chat) {
        conversation.selection = selection
        conversation.preference = desired
        checkpoint(chat)
      },
    })
  } else {
    const selection = await applySelection(channel, conversation, desired, signal)
    signal.throwIfAborted()
    const [instruction, ...task] = prompt.split('\n\n')
    await job.beforeSubmit?.()
    result = await submit(channel, id, {
      instruction, text: task.join('\n\n'), live, commandText: job.commandText,
      model: selection.model ?? 'default', paperChat: conversation.chat,
    }, { signal, control, emit, checkpoint,
      // applySelection already verified the model. Text-only reviews also
      // reject tool-bearing replies and never surface an approval action.
      prepareTextSession: job.textOnly ? async () => signal.throwIfAborted() : undefined })
  }
  conversation.chat = result.paperChat
  return result.text || '任务已结束，' + name + '没有返回文字。'
}

// The plugin defines the identity once, never a browser request.
export function sideChat(name, service = 'orca') {
  return {
    localOrca: () => localOrca(name, service),
    localBot: transport => localBot(name, transport),
    catalog: (transport, initialize) => catalog(name, transport, initialize),
    commands: (transport, conversation, fields) => commands(name, transport, conversation, fields),
    turn: (transport, data, conversation, prompt, job) => turn(name, transport, data, conversation, prompt, job),
  }
}
