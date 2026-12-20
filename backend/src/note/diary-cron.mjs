import { localNoteBot, localOrca } from './agent-orca.mjs'

const name = 'YY · 小记 · 每日科研日记'
const owner = { selector: { kind: 'self' } }
const daily = /^FREQ=DAILY;BYHOUR=([01]?\d|2[0-3]);BYMINUTE=([0-5]?\d)$/
const clock = /^([01]\d|2[0-3]):[0-5]\d$/
const complete = new Set(['completed', 'dispatch_failed', 'skipped_precheck', 'skipped_missed',
  'skipped_unavailable', 'skipped_needs_interactive_auth'])
const timezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone
const defaults = () => ({
  state: 'ready', enabled: false, time: '22:00', scheduled: false, running: false, timezone: timezone(),
})
const identity = bot => 'yy-note-diary-v1:' + bot.id
const running = run => !complete.has(run.status)
const stamp = value => Number.isFinite(value) && value > 0

function failure(error) {
  const status = defaults()
  switch (error?.message) {
    case 'missing': return { ...status, state: 'missing', hint: '请先创建小记。' }
    case 'ambiguous': return { ...status, state: 'conflict', hint: '本机有多个小记，请在 Orca 中核对。' }
    case 'paused': return { ...status, state: 'unavailable', hint: '请先在 Orca 中启用小记。' }
    case 'conflict': return { ...status, state: 'conflict', hint: '同名计划、执行目标或内容发生变化，请在 Orca 中核对，已保留原计划。' }
    default: return { ...status, state: 'unavailable', hint: '暂时无法核对日记计划，请检查本机 Orca。' }
  }
}

// A matching name alone is not evidence that this is our task. Never adopt a
// changed prompt, pinned agent, command, external destination or extra trigger.
function checkTask(row, bot, prompt) {
  const target = row.bot
  const parsed = daily.exec(row.rrule)
  if (!parsed || !row.id || row.creationKey !== identity(bot) || row.name !== name ||
      row.prompt !== prompt || row.executionTargetType !== 'local' || row.createdBy ||
      target?.botId !== bot.id || target.runsIn !== 'new' || target.resultsTo !== 'none' ||
      target.home || target.chat || target.agentSetup || row.precheck || row.on?.length ||
      row.once || row.workspaceMode !== 'existing' || typeof row.enabled !== 'boolean' || !row.timezone)
    throw Error('conflict')
  return parsed[1].padStart(2, '0') + ':' + parsed[2].padStart(2, '0')
}

async function inspect(call, bot, prompt) {
  const { automations } = await call('automation.list', owner)
  const matches = automations.filter(item => item.creationKey === identity(bot) || item.name === name)
  if (!matches.length) return { status: defaults() }
  if (matches.length !== 1) throw Error('conflict')
  const [task] = matches
  const time = checkTask(task, bot, prompt)
  // Request a bounded preview and project only state and times. No chat output
  // or absolute path from an Orca automation is sent back to the browser.
  const { runs } = await call('automation.runs', {
    automationId: task.id, expectedOwner: owner, limit: 32, preview: true,
  })
  if (!Array.isArray(runs) || runs.some(run => run.automationId !== task.id)) throw Error('unavailable')
  const status = {
    state: 'ready', enabled: task.enabled, scheduled: true, time, timezone: task.timezone,
    running: runs.some(running),
    ...(stamp(task.nextRunAt) && task.enabled && { nextRunAt: task.nextRunAt }),
    ...(stamp(task.lastRunAt) && { lastRunAt: task.lastRunAt }),
    ...(stamp(task.createdAt) && { createdAt: task.createdAt }),
    ...(runs[0] && { lastRunStatus: runs[0].status }),
  }
  return { status, task, runs }
}

// Scope is the local 小记 only. Prompt and Bot are server-owned; the client
// can change only the enabled flag and local wall-clock time.
export function createDiaryCron({ getTransport = localOrca, prompt }) {
  let writing, reading, unresolvedRun

  async function operate(action, input, session) {
    if (typeof prompt !== 'string' || !prompt.trim()) throw Error('unavailable')
    const transport = session?.transport ?? await getTransport()
    const bot = action === 'status' && session ? session.bot : await localNoteBot(transport)
    if (session && bot.id !== session.bot.id) throw Error('conflict')
    const { call } = transport
    const read = () => inspect(call, bot, prompt)
    const { status, task, runs } = await read()
    if (unresolvedRun && task?.id === unresolvedRun.taskId) {
      if (runs.some(run => run.trigger === 'manual' && !unresolvedRun.known.has(run.id))) unresolvedRun = undefined
      else if (action !== 'configure') return { ...status, state: 'unknown', hint: '上次补记结果待核对，未再次触发。' }
    }
    if (action === 'status') return status
    const run = action === 'run'
    if (run) {
      // Let Orca claim an imminent or overdue scheduled slot before attempting
      // manual catch-up. Both use the same prompt and daily destinations.
      if (!status.enabled || status.running || status.nextRunAt <= Date.now() + 60000) return status
    } else if (!task && !input.enabled) return { ...status, time: input.time }
    else if (status.enabled === input.enabled && status.time === input.time && status.timezone === timezone()) return status

    if (task) {
      const { automation } = await call('automation.show', { id: task.id, expectedOwner: owner })
      checkTask(automation, bot, prompt)
      if (automation.id !== task.id || automation.updatedAt !== task.updatedAt ||
          automation.enabled !== task.enabled || automation.rrule !== task.rrule ||
          automation.timezone !== task.timezone || automation.lastRunAt !== task.lastRunAt) throw Error('conflict')
    }

    if (run) {
      const known = new Set(runs.map(entry => entry.id))
      try {
        const { run: receipt } = await call('automation.runNow', { id: task.id, expectedOwner: owner })
        if (receipt?.automationId === task.id && receipt.id && !known.has(receipt.id)) {
          return { ...status, triggered: true, running: running(receipt), lastRunStatus: receipt.status,
            lastRunAt: receipt.createdAt ?? Date.now() }
        }
      } catch { /* A missing receipt need not mean a missing run. */ }
      const checked = await read().catch(() => null)
      if (checked?.task?.id === task.id && checked.runs.some(entry => entry.trigger === 'manual' && !known.has(entry.id)))
        return { ...checked.status, triggered: true }
      unresolvedRun = { taskId: task.id, known }
      return { ...status, state: 'unknown', hint: '无法确认补记是否开始，请核对 Orca 运行记录。' }
    }

    const { enabled, time } = input
    const [hour, minute] = time.split(':').map(Number)
    const schedule = { rrule: 'FREQ=DAILY;BYHOUR=' + hour + ';BYMINUTE=' + minute,
      dtstart: Date.now(), timezone: timezone(), timezoneExplicit: true }
    try {
      if (task) {
        const changed = status.time !== time || status.timezone !== schedule.timezone
        await call('automation.update', { id: task.id, expectedOwner: owner,
          updates: { enabled, ...(changed && schedule) } })
      } else {
        await call('automation.create', {
          creationKey: identity(bot), name, prompt, agentId: bot.agent, workspaceMode: 'existing',
          bot: { botId: bot.id, runsIn: 'new', resultsTo: 'none' },
          enabled, ...schedule, destination: owner,
        })
      }
    } catch { /* Reconcile with the same host. Never repeat the write here. */ }
    const saved = await read().catch(() => null)
    if (saved?.task && (!task || saved.task.id === task.id) && saved.status.time === time &&
        saved.status.enabled === enabled && saved.status.timezone === schedule.timezone) return saved.status
    return { ...status, state: 'unknown', hint: '无法确认日记计划变更，请重新检测。' }
  }

  function change(action, input, session) {
    if (writing) return Promise.resolve({ ...defaults(), state: 'unavailable', hint: '日记计划正在处理，请稍后重新检测。' })
    writing = operate(action, input, session).catch(failure).finally(() => { writing = undefined })
    return writing
  }

  return {
    status(session) {
      if (writing) return writing
      if (session) return operate('status', undefined, session).catch(failure)
      reading ??= operate('status').catch(failure).finally(() => { reading = undefined })
      return reading
    },
    configure(input, session) {
      if (typeof input?.enabled !== 'boolean' || typeof input.time !== 'string' || !clock.test(input.time))
        return Promise.resolve({ ...defaults(), state: 'unavailable', hint: '请选择有效的本地时间（HH:mm）。' })
      return change('configure', input, session)
    },
    runNow: session => change('run', undefined, session),
    busy: () => !!writing,
  }
}
