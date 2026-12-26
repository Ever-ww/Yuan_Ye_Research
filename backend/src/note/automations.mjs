import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { diaryBinding } from './diary-binding.mjs'
import { localNoteBot, localOrca } from './agent-orca.mjs'
import { journal, localDate, validDate } from './automation-files.mjs'
import { createDiaryCron } from './diary-cron.mjs'
import { diaryPrompt } from './diary-prompt.mjs'
import { createPaperSubscription } from './paper-subscription.mjs'
import { diagnose, traceHeaders, withTrace } from '../yy/diagnostics.mjs'
import { diaryIndex, diaryPlan } from './skills/yy-agent-diary/scripts/diary.mjs'

const defaults = { initialized: false, papers: true, enabled: false, time: '22:00' }
const clock = /^([01]\d|2[0-3]):[0-5]\d$/

export function validOperation(body) {
  if (body?.confirm !== true) return false
  if (body.action === 'run' || body.action === 'retry') return Object.keys(body).length === 2
  return body.action === 'save' && Object.keys(body).length === 5 &&
    typeof body.papers === 'boolean' && typeof body.enabled === 'boolean' &&
    typeof body.time === 'string' && clock.test(body.time)
}

export async function createNoteAutomations({ events, data, getPort, getTransport = localOrca, binding = diaryBinding, ensureMarkdown,
  cron = createDiaryCron({ getTransport, prompt: diaryPrompt(data) }),
  paper = createPaperSubscription({ events, data, getPort, getTransport }),
}) {
  const store = journal(data, 'automations', defaults)
  let config, saving = false, closed = false, warning, revision = 0
  const indexPath = join(data, '个人笔记', 'Agent日记', 'index.md')
  const stamp = () => lstat(indexPath).then(stat => stat.mtimeMs, () => 0)
  let lastIndex = await stamp()
  try {
    config = await store.read()
    if (typeof config.papers !== 'boolean' || typeof config.enabled !== 'boolean' ||
        !clock.test(config.time) || (config.enabled && !validDate(config.start))) throw Error('settings')
  } catch {
    await paper.close()
    throw Error('settings')
  }

  // Seed the diary register before the first vault view. Keep a custom index intact.
  try {
    const result = await diaryIndex(data)
    if (result.conflict) warning = '日记索引有手写修改，已保留原文件。'
    const updated = await stamp()
    if (updated !== lastIndex) {
      const response = await fetch('http://127.0.0.1:' + await getPort() + '/api/notes?refresh=true',
        { headers: traceHeaders(), redirect: 'error', signal: AbortSignal.timeout(5000) })
      await response.body?.cancel()
      if (!response.ok) throw Error('refresh')
      lastIndex = updated
    }
  } catch (error) {
    diagnose('note', 'diary.index.error', { error }, 'warn')
    warning = '请检查个人笔记中的 Agent日记目录和索引。'
  }
  // The preference survives outages. Only a confirmed, unambiguous local
  // Bot can register a subscription. Its creation time is the import boundary.
  let looking, timer, cachedTransport, recovery
  function bindPapers(session) {
    if (!session?.bot || !config.papers || closed) return paper.enable(false)
    const { id, createdAt } = session.bot
    const since = Math.max(createdAt, Date.parse(config.papersFrom) || 0)
    paper.enable(true, since, id)
  }

  function detect(background = false) {
    if (looking) return looking
    looking = (async () => {
      let session
      try {
        const transport = (background && cachedTransport) || await getTransport()
        const bot = await localNoteBot(transport)
        if (!Number.isSafeInteger(bot.createdAt) || bot.createdAt < 1) throw Error('unavailable')
        cachedTransport = transport
        session = { state: 'ready', bot, transport, data }
      } catch (error) {
        cachedTransport = undefined
        session = { state: error.message === 'missing' ? 'missing'
          : error.message === 'ambiguous' ? 'conflict' : 'unavailable' }
      }
      // Install before the first paper can start an Orca side chat. This
      // skill is independent of both automation preferences and the MCP.
      if (session.bot && !closed) await ensureMarkdown?.(session)
      if (!closed) bindPapers(session)
      return session
    })().finally(() => { looking = undefined })
    return looking
  }

  async function activity() {
    const updated = await stamp()
    if (updated !== lastIndex) { lastIndex = updated; revision++ }
    const state = paper.current()
    return { ...state, revision: state.revision + revision }
  }

  async function plan(session) {
    if (!session.bot) return { state: session.state, enabled: false, time: config.time }
    const current = await cron.status(session)
    if (current.state !== 'ready') return { ...current, enabled: config.enabled, time: config.time }
    if (!current.scheduled) return { ...current, time: config.time }
    return current
  }

  function authorized(session, diary) {
    return config.enabled && session.bot?.id === config.diaryBot && diary.state === 'ready' && diary.enabled
  }

  async function isActive(session, diary) {
    return authorized(session, diary) && (await binding(session)).state === 'connected'
  }

  async function view(session, diary, hint) {
    if (diary.state === 'ready' && diary.enabled) {
      const loaded = await isActive(session, diary)
      diary = { ...diary, loaded, ...(!loaded && { hint: '日记技能未就绪，请核对小记的技能，再关闭并重新开启每日总结。' }) }
    }
    return { initialized: config.initialized, bot: session.state,
      papers: session.state === 'missing' ? false : config.papers,
      paper: await activity(), diary, hint: [hint, warning].filter(Boolean).join(' ') || undefined }
  }

  // No writes on settings reads. Reconcile an earlier YY installation only
  // with the same live Bot and the exact native task the user enabled.
  async function resume(session) {
    if (!config.enabled || !session.bot || closed || saving) return
    const diary = await plan(session)
    if (diary.state !== 'ready' || closed || saving) return
    if (!diary.enabled) {
      if (config.diaryBot === session.bot.id) {
        const result = await binding(session, 'remove')
        if (result.state !== 'disconnected') warning = result.hint
      }
      config = { ...config, enabled: false }
      await store.write(config)
      return
    }
    if (!config.diaryBot) {
      const result = await binding(session, 'install')
      if (result.state !== 'connected') { warning = result.hint; return }
      config = { ...config, diaryBot: session.bot.id }
      await store.write(config)
    }
    if (diary.running || !await isActive(session, diary)) return
    const today = localDate()
    if (diary.lastRunStatus !== 'skipped_missed' && diary.lastRunAt && localDate(new Date(diary.lastRunAt)) >= today) return
    const { pending } = await diaryPlan(data, config.start, today)
    const due = new Date().toTimeString().slice(0, 5) >= diary.time
    if (!closed && !saving && config.enabled && pending.some(date => date < today || due)) {
      const run = await cron.runNow(session)
      diagnose('note', 'diary.catchup', { count: pending.length, dispatched: run.triggered, ok: run.state === 'ready' })
      if (run.state !== 'ready') warning = run.hint || '无法核对日记补记状态。'
    }
  }

  // A direct creation in Orca has no YY callback. A low-frequency identity
  // check catches both creation and deletion, while uploads stay event-driven.
  function refreshBot() {
    if (closed || saving || recovery) return
    recovery = withTrace(() => detect(true).then(async session => {
      if (session.bot && config.enabled && !resumed) {
        resumed = true
        await resume(session)
      } else if (!session.bot) resumed = false
    }).catch(error => {
      diagnose('note', 'automation.resume.error', { error }, 'warn')
      warning = '小记自动化尚未确认，请重新检测。'
    }))
      .finally(() => { recovery = undefined })
  }
  let resumed = false
  if (events || config.enabled) refreshBot()
  if (events) timer = setInterval(refreshBot, 60000).unref()

  async function change(body) {
    if (!validOperation(body)) throw Error('invalid')
    if (closed || saving || cron.busy()) throw Error('busy')
    if (body.action === 'run' && !config.enabled) throw Error('invalid')
    saving = true
    try {
      await recovery
      const session = await detect()
      const current = await plan(session)
      if (!session.bot) return view(session, current, '小记暂不可用，未更改设置。')
      if (body.action === 'retry') {
        if (!config.papers) throw Error('invalid')
        void paper.retry()
        return view(session, current, '已请求核对待处理论文。')
      }
      if (body.action === 'run') {
        if (!await isActive(session, current)) throw Error('invalid')
        const diary = await cron.runNow(session)
        diagnose('note', 'diary.run', { dispatched: diary.triggered, ok: diary.state === 'ready' })
        return view(session, diary, diary.triggered ? '已向 Orca 提交补记。' :
          diary.hint || '计划正在执行、即将执行或已停用，未重复提交。')
      }
      const next = { ...config, initialized: true, papers: body.papers }
      if (!config.papers && body.papers) next.papersFrom = new Date().toISOString()
      let diary = current, hint
      if (current.state === 'ready') {
        const skill = body.enabled ? await binding(session, 'install') : undefined
        if (skill && skill.state !== 'connected') {
          hint = skill.hint || '无法加载日记技能，未开启每日总结。'
        } else {
          diary = await cron.configure({ enabled: body.enabled, time: body.time }, session)
          if (diary.state === 'ready' && diary.enabled === body.enabled) {
            if (diary.enabled && (!config.enabled || config.diaryBot !== session.bot.id)) next.start = localDate()
            next.enabled = diary.enabled
            next.time = diary.time
            if (diary.enabled) next.diaryBot = session.bot.id
            resumed = diary.enabled
          } else {
            hint = '日记计划未确认，请重新检测。'
            if (skill?.changed && !current.enabled && diary.state !== 'unknown') await binding(session, 'remove')
          }
        }
      } else hint = '已保存论文订阅。日记计划未确认，请重新检测。'
      await store.write(next)
      config = next
      bindPapers(session)
      if (current.state === 'ready' && diary.state === 'ready' && !body.enabled && !diary.enabled &&
          (current.enabled || config.diaryBot === session.bot.id)) {
        const skill = await binding(session, 'remove')
        if (skill.state !== 'disconnected') hint = skill.hint || '计划已停用，技能入口需核对。'
      }
      diagnose('note', 'automation.saved', { ok: !hint, enabled: config.enabled }, hint ? 'warn' : 'info')
      return view(session, diary, hint)
    } finally { saving = false }
  }
  return {
    activity, change, refreshBot,
    async paperStatus() {
      await recovery
      const session = await detect()
      return { bot: session.state, papers: config.papers }
    },
    async diaryActive() {
      if (!config.enabled || closed || saving) return false
      const session = await detect()
      return isActive(session, await plan(session))
    },
    async status() {
      await recovery
      const session = await detect()
      return view(session, await plan(session))
    },
    busy: () => saving || paper.busy() || cron.busy(),
    async close() {
      closed = true
      clearInterval(timer)
      await Promise.all([recovery, paper.close()])
    },
  }
}
