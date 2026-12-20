'use strict'

// YY verifies receipts, cancellation and streams. Write owns project chats.
const { createInterface } = require('node:readline')
const { connection, runtime, submit, createBot, confirmChat, configureChat } = require('../orca/bot.cjs')
const { reconcileSwitch, submitSwitch } = require('./orca-switch.cjs')
const { WriterControl, recoverSteer } = require('./orca-steer.cjs')
const { observeWriter, recoverWriter } = require('./orca-recovery.cjs')
const { confirmProjectChat, launchProjectChat, nameProjectChat } = require('./orca-workspace.cjs')
const { createToolReporter } = require('./orca-tools.cjs')
const { PromptCards } = require('./orca-prompts.cjs')
const { sessionCommands } = require('../orca/orca-commands.cjs')
const { validateImages } = require('../orca/orca-images.cjs')

const writerName = '小编'
const valid = value => typeof value === 'string' && value.trim() && value.length <= 512 && !/[\0-\x1f]/.test(value)

async function candidates(transport, catalog) {
  const { call } = transport
  const [{ botsEnabled, bots }, installed, launch, choices] = await Promise.all([
    call('bots.list'), call('preflight.installedAgents', {}),
    call('settings.getAgentLaunch'), call('bots.agentChoices', {}),
  ])
  const local = bots.filter(b => b.name === writerName && b.hostId === 'local')
  const unavailable = reason => ({ bots: [], agents: [], reason })
  if (local.length > 1) return unavailable('ambiguous')
  if (!botsEnabled || local[0]?.paused) return unavailable('paused')
  if (!local.length) return unavailable('missing')
  const enabled = new Set(choices.newChatAgents.filter(({ agent, unavailable }) =>
    !unavailable && !choices.unavailable?.[agent] && installed.agents.includes(agent) &&
    !installed.settings?.disabledTuiAgents?.includes(agent) &&
    !launch.settings.disabledTuiAgents?.includes(agent)).map(a => a.agent))
  const { id, name, agent, launch: config } = local[0]
  const defaults = launch.settings.agentChoices?.defaults?.[agent]
  const model = config?.model ?? defaults?.model ?? 'default'
  const effort = config?.options?.effort ?? (defaults?.model === model ? defaults?.options?.effort : undefined)
  if (![id, agent, model].every(valid) || !enabled.has(agent)) return unavailable('unavailable')
  const bot = { id, name, agent, model, ...(valid(effort) ? { effort } : {}) }
  let agents = []
  if (catalog && transport.creationOptions) {
    const inventory = await transport.creationOptions()
    agents = inventory.agents.filter(a => enabled.has(a.id)).map(({id, models}) => ({ id, models }))
  }
  if (!agents.some(a => a.id === agent)) agents.unshift({ id: agent, models: [] })
  return { bots: [bot], agents }
}

function validate(selection, bot, agents) {
  const agent = agents.find(a => a.id === selection.agent)
  const model = agent?.models.find(m => m.id === selection.model)
  const inherited = bot.agent === selection.agent && bot.model === selection.model
  if (!agent || (selection.model && !model && !inherited) ||
      (selection.effort && !model?.efforts.some(e => e.id === selection.effort))) throw Error('selection')
}

async function selectedTurn(transport, id, input, emit, record, signal, control) {
  const { selection } = input
  const { call } = transport
  const chat = await reconcileSwitch(transport, input.paperChat, record)
  const snapshot = await call('agent.read', { id, limit: 1 })
  if (!valid(snapshot.agent) || snapshot.state === 'working' ||
      (snapshot.orcaSessionId && snapshot.orcaSessionId !== id)) throw Error('context')
  const last = await confirmChat(call, chat ?? { id }, true)
  if (!chat) {
    if (snapshot.agent !== selection.agent) throw Error('selection')
    record({ id })
    signal?.throwIfAborted()
    await nameProjectChat(call, id, input.title)
  }
  const previous = last ? { id, lastTurn: last.lastTurn } : null
  if (chat?.requestId && previous) record(previous)
  signal?.throwIfAborted()
  const sameAgent = selection.agent === snapshot.agent
  if (!sameAgent || input.images?.length) {
    if (sameAgent) await configureChat(transport, id, selection, signal)
    control?.emit({ ready: false })
    const prompt = input.commandText || input.instruction + '\n\n' + input.text.trim()
    return submitSwitch(transport, {
      id, prompt, selection, live: input.live, signal, emit, checkpoint: record, previous,
      ...(input.images?.length && { images: input.images, sameAgent }),
      blocked: control?.blocked, control,
    })
  }
  await configureChat(transport, id, selection, signal)
  return submit(transport, id, { ...input, paperChat: previous, model: selection.model || 'default' },
    { emit, checkpoint: record, signal, control })
}

async function writer(transport, input, emit, record, signal, control, emitTool) {
  if (input.op === 'recover') return recoverWriter(transport, input, signal)
  if (input.op === 'connect' || input.op === 'disconnect') return connection(transport, input)
  if (input.op === 'options') return transport.creationOptions()
  if (input.op === 'create') return createBot(transport, input, writerName, signal)
  if (!['list', 'write', 'resolve', 'commands'].includes(input.op)) throw Error('protocol')
  const inventory = await candidates(transport, input.op === 'list' || !!input.selection)
  if (input.op === 'list') return inventory
  const [bot] = inventory.bots
  if (!bot || bot.id !== input.botId) throw Error('changed')
  if (input.op === 'commands') {
    if (!valid(input.paperChat?.id)) throw Error('context')
    await confirmProjectChat(transport.call, input.cwd, input.paperChat.id, signal)
    return sessionCommands(transport, input.paperChat, input.agent, input.command, input.instructions, record)
  }
  if (input.op === 'resolve') {
    // Older YY versions keyed branches by model. Only consider locally saved
    // branches that Orca still attributes to this exact writer.
    const { chats } = await transport.call('bots.chats', { botId: bot.id, all: true })
    return { index: input.ids.findIndex(id => chats.some(c => c.home === false && c.id === id)) }
  }
  if (bot.name !== input.name || bot.agent !== input.agent || bot.model !== input.model) throw Error('changed')
  if (input.images !== undefined) validateImages(input.images)
  if (input.selection) validate(input.selection, bot, inventory.agents)
  const picked = input.selection ?? { agent: bot.agent }
  const inherit = (!input.selection || input.paperChat === null) &&
    picked.agent === bot.agent && (!picked.model || picked.model === bot.model)
  input = { ...input, selection: {
    agent: picked.agent,
    model: picked.model || (inherit && bot.model !== 'default' ? bot.model : undefined),
    effort: picked.effort || (inherit ? bot.effort : undefined),
  } }
  transport = observeWriter(transport, signal, control)
  if (input.live && emitTool) transport.projectTool = createToolReporter(input.cwd, emitTool)
  if (control instanceof WriterControl) control.transport = transport

  // One native project chat per local conversation. Legacy Bot branches remain
  // readable by recoverWriter but cannot receive new manuscript instructions.
  signal?.throwIfAborted()
  let id = input.paperChat?.id
  if (input.paperChat === null) {
    id = await launchProjectChat(transport, input, signal)
    if (!valid(id)) throw Error('chat')
    if (input.reserved?.includes(id)) throw Error('reserved')
  } else {
    if (!valid(id)) throw Error('chat')
    await confirmProjectChat(transport.call, input.cwd, id, signal)
  }
  signal?.throwIfAborted()
  if (input.prompts === true && control instanceof WriterControl) {
    control.prompts = new PromptCards(transport, input.cwd, id, control.signal, control.emit)
  }
  if (input.paperChat?.requestId?.startsWith('steer:')) {
    input = { ...input, paperChat: await recoverSteer(transport, input.paperChat, record) }
  }
  // A plain request has no provisional text or tools. agent.read snapshots
  // during a build could otherwise mistake a progress update for the answer.
  return selectedTurn(transport, id, input, input.live ? emit : undefined, record, signal, control)
}

module.exports = { writer }
if (require.main === module) {
  const send = (frame, done) => process.stdout.write(JSON.stringify(frame) + '\n', done)
  const done = result => send(result, () => process.exit(0))
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  input.once('line', line => {
    const controller = new AbortController()
    let control
    input.on('line', cmd => {
      if (cmd === 'stop') controller.abort()
      else if (control) {
        try { control.command(JSON.parse(cmd)) } catch { controller.abort() }
      }
    })
    Promise.resolve().then(() => {
      const job = JSON.parse(line)
      const transport = runtime(job.launcher, writerName)
      const record = checkpoint => send({ checkpoint })
      // Even unnumbered HTTP callers need a dispatch marker for uncertain
      // delivery. Only a request with a turn ID can expose the Steer sender.
      control = job.op === 'write'
        ? new WriterControl(transport, controller.signal, frame => send({ control: frame }), record, job.steerable === true)
        : undefined
      return writer(transport, job, delta => send({ delta }), record, controller.signal, control,
        tool => send({ tool }))
    }).then(done, err => {
      const allowed = ['changed', 'chat', 'context', 'pending', 'send', 'timeout', 'turn', 'reply',
        'images', 'upload', 'image_model', 'command_unavailable', 'command_unknown',
        'selection', 'unsupported', 'reserved', 'steer', 'transport', 'agent_timeout', 'agent_failure', 'workspace']
      done({ error: allowed.includes(err?.message) ? err.message : 'protocol' })
    })
  })
}
