import { createHash } from 'node:crypto'
import { guidePrefix } from './automation-files.mjs'

// All dates are local calendar dates. On DST transitions the next midnight
// can be 23 or 25 hours away, so do not derive it with a fixed millisecond offset.
function dayBounds(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date)) throw Error('日记日期无效。')
  const [year, month, day] = date.split('-').map(Number)
  const start = new Date(year, month - 1, day)
  if (start.getFullYear() !== year || start.getMonth() + 1 !== month || start.getDate() !== day)
    throw Error('日记日期无效。')
  return [+start, +new Date(year, month - 1, day + 1)]
}

const privateLine = /(?:authorization|bearer\s+\S|api[-_ ]?key|(?:access|refresh|device)[-_ ]?token|password|passwd|secret|cookie|token["']?\s*[:=]|私钥|密钥|口令|密码|orca:(?:\/\/|%2f)|#pairing=|\b(?:gh[pousr]_|sk-|eyJ)[\w.-]{8,}|[a-z0-9+/=_-]{48,})/i
function clean(value) {
  if (typeof value !== 'string' || /-----BEGIN [A-Z ]*PRIVATE KEY-----/i.test(value)) return ''
  return value.replace(/\x1b\[[\d;]*m/g, '').replace(/[\0-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu, '')
    .split('\n').map(line => privateLine.test(line) ? '（敏感内容已隐藏）'
      : line.replace(/\b(?:https?|wss?):\/\/\S+/gi, '（链接）')
        .replace(/(?:[a-z]:[\\/]|\/(?:home|Users|root|var|etc|tmp)\/)[^\s"'<>]+/gi, '（本机路径）'))
    .join('\n').trim().toWellFormed()
}

const validId = id => typeof id === 'string' && !!id.trim() && id.length <= 512 && !/[\0-\x1f]/.test(id)
const local = id => id == null || id === 'local'
const dayMarker = '[YY:NOTE:DIARY:v1]'

// Do not use previewMessages, title, lastAsked, lastSaid or raw transcript paths:
// they can contain prompts from another day or unrelated external CLI sessions.
async function inventory(call, start, end, problems) {
  const chats = new Map()
  function add(id, label, latest, created) {
    if (!validId(id)) return problems.add('有聊天缺少有效的会话标识。')
    const chat = chats.get(id) || { latest: 0, earliest: Infinity }
    if (label) chat.label = clean(label).slice(0, 64)
    // A chat can have several archive rows. Only skip it if every source
    // confirms it started later than the requested day.
    chat.earliest = Math.min(chat.earliest, created > 0 && created <= latest ? created : 0)
    chat.latest = Math.max(chat.latest, Number.isFinite(latest) && latest > 0 ? latest : Infinity)
    chats.set(id, chat)
  }
  try {
    const result = await call('aiVault.listSessions', { unlimited: true })
    if (result.cancelled || result.unchanged || result.wslReaderPreparing ||
        result.issues?.some(issue => local(issue.executionHostId) && issue.kind !== 'notice')) {
      problems.add('历史会话目录扫描不完整。')
    }
    for (const row of result.sessions) {
      if (!local(row.executionHostId) || !row.structuredSession) continue
      const latest = Math.max(...[row.updatedAt, row.modifiedAt].map(d => Date.parse(d) || 0))
      add(row.structuredSession.sessionId, '', latest, Date.parse(row.createdAt))
    }
  } catch { problems.add('历史会话目录不可用，可能缺少已关闭的聊天。') }
  try {
    const result = await call('agent.list', {})
    if (result.truncated || (result.hostScope && !result.hostScope.hostIds.includes('local'))) {
      problems.add('打开的项目聊天列表不完整。')
    }
    for (const row of result.agents) {
      if (row.kind === 'chat' && local(row.hostId)) add(row.orcaSessionId, row.repo || row.workspace, row.updatedAt)
    }
  } catch { problems.add('打开的项目聊天列表不可用。') }
  try {
    const result = await call('bots.list')
    if (result.botsEnabled === false) problems.add('Orca Bot 已停用，可能缺少 Bot 聊天。')
    for (const bot of result.bots) {
      if (!local(bot.hostId)) continue
      if (!validId(bot.id)) { problems.add('有 Bot 缺少有效标识。'); continue }
      try {
        const data = await call('bots.chats', { botId: bot.id, all: true })
        for (const row of data.chats) {
          if (row.reason !== 'other-host') {
            add(row.id, (bot.name || 'Bot') + (row.home ? '·主聊天' : '·支线'), row.lastActivityAt)
          }
        }
      } catch { problems.add('部分 Bot 聊天列表不可用。') }
    }
  } catch { problems.add('Bot 列表不可用。') }
  return [...chats].filter(([, row]) => row.latest >= start && row.earliest < end)
}

const shell = /^(?:shell|shell_command|exec_command|bash|powershell|terminal|run_command|command_execution|write_stdin)$/i
const evidence = /(?:\b(?:passed|failed|errors?|accuracy|precision|recall|loss|f1|auc|rmse|mae|result|score|exit code|tests?|train|epoch|duration)\b|成功|失败|错误|准确率|精确率|召回率|耗时|指标|损失|结果|完成|^\s*[-+]?\d+(?:\.\d+)?%?\s*$)/i
const diagnostic = /(?:\b(?:[\w.]+(?:Error|Exception)|ENOENT|EACCES|EPERM|not found|no such file|no module named|permission denied|cannot import)\b|缺少|缺失|找不到|未安装|无法导入|出错|异常)/i

function project(body) {
  if (body.kind === 'message' && ['user', 'assistant'].includes(body.role)) {
    if (!Array.isArray(body.blocks)) throw Error('message')
    if (body.command?.idle) return
    const text = body.blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
      .split('\n').filter(line => !line.startsWith(guidePrefix)).join('\n')
    return { role: body.role, text: text || '（非文本消息）' }
  }
  if (body.kind === 'status' && body.failure) return { role: 'error', text: body.text || '执行失败' }
  if (body.kind === 'diff') {
    const paths = (body.paths ?? [body.path]).filter(validId).map(p => p.split(/[\\/]/).at(-1))
    return { role: 'tool', text: '文件变更记录 ' + paths.join('、') }
  }
  if (body.kind !== 'tool-call') return
  // A tool's completion alone is not proof that a command or experiment
  // succeeded. Only pass short, result-bearing lines from command tools.
  // Never forward arguments, file reads, MCP responses, or complete patches.
  const name = body.name || ''
  const label = !body.mcpIdentity && shell.test(name) ? '命令' : /^(apply_patch|edit|write|write_file|edit_file)$/i.test(name)
    ? '编辑' : '工具'
  const status = ({ completed: '已返回', running: '运行中', failed: '失败' })[body.state] || '状态不明'
  const output = label === '命令' && typeof body.output?.head === 'string'
    ? clean(body.output.head).split('\n').filter(line => line.length <= 350 &&
      (evidence.test(line) || diagnostic.test(line))).slice(-10)
    : []
  const exit = label === '命令' && Number.isSafeInteger(body.exitCode) ? '，退出码 ' + body.exitCode : ''
  return { role: 'tool', text: [label + status + exit, ...output].join('\n') }
}

async function history(call, id, label, start, end, issues) {
  const key = createHash('sha256').update(id).digest('hex').slice(0, 10)
  const chat = [label, key].filter(Boolean).join(' · ')
  const rows = new Map()
  const diaryTurns = new Set()
  function collect(page) {
    for (const row of page.items) {
      const { itemId, observedAt, body, turnScope } = row
      if (!validId(itemId) || !body || !Number.isFinite(observedAt) || observedAt <= 0) throw Error('item')
      // Orca retains the start timestamp on a completed tool's journal row.
      // Attribute its result to completion when Orca reports a duration.
      const at = body.kind === 'tool-call' && ['completed', 'failed'].includes(body.state) &&
          Number.isFinite(body.durationMs) && body.durationMs > 0
        ? observedAt + body.durationMs : observedAt
      if (at >= end || rows.has(itemId)) continue
      const turn = turnScope?.turnItemId
      const user = !row.agentId && body.kind === 'message' && body.role === 'user'
      if (at < start && !user) continue
      const event = project(body)
      if (!event) continue
      const diary = user && (event.text.trimStart().startsWith(dayMarker) ||
        (body.origin === 'automation-run' && body.automationRun?.automation?.name === 'YY · 小记 · 每日科研日记'))
      if (diary && turn) diaryTurns.add(turn)
      const entry = { turn, diary, user, sequence: row.sequence, index: row.sequenceIndex ?? 0 }
      if (at >= start && !diary) {
        const text = clean(event.text) || '（内容已隐藏）'
        const max = event.role === 'tool' ? 700 : 3000
        const shortened = row.shortened || body.output?.truncated || text.length > max
        // Long replies and training logs often put their actual result last.
        const preview = text.length > max
          ? text.slice(0, max / 2) + '\n…\n' + text.slice(3 - max / 2) : text
        entry.data = { chat, role: event.role, text: preview.toWellFormed(), at, ...(shortened && { shortened: true }) }
      }
      rows.set(itemId, entry)
    }
  }
  let diary = false
  let cursor, epoch, fence
  try {
    // A recovered journal is ordered by sequence, not wall time. A page of
    // old timestamps cannot prove all older pages are outside this day.
    for (let n = 0; ; n++) {
      if (n >= 512) throw Error('limit')
      const { ok, page } = await call('agentSession.history', {
        sessionId: id, limit: 200, ...(cursor ? { direction: 'before', cursor } : { direction: 'tail' }),
      })
      if (!ok || page?.sessionId !== id || !validId(page.epoch) || !Array.isArray(page.items) ||
          typeof page.hasOlder !== 'boolean' || (cursor && (page.epoch !== epoch || page.fence !== fence))) {
        throw Error('history')
      }
      epoch = page.epoch
      fence = page.fence
      collect(page)
      if (!page.hasOlder) break
      const next = page.window?.oldest
      if (next?.epoch !== epoch || !Number.isSafeInteger(next.sequence) || next.sequence < 1 ||
          (cursor && next.sequence >= cursor.sequence)) throw Error('cursor')
      cursor = next
    }
  } catch {
    issues.add('部分聊天的历史记录不完整，需重新核对。')
    // Keep verified exchanges. Without the previous page, orphaned tool
    // results and assistant replies could belong to a diary run.
    diary = true
  }
  // A diary invocation can cross midnight. Keep only the marker (never the
  // prior day's message) to exclude its assistant response and tool rows.
  const entries = []
  for (const row of [...rows.values()].sort((a, b) => a.sequence - b.sequence || a.index - b.index)) {
    if (row.user) diary = row.diary
    if (row.data && !diary && !diaryTurns.has(row.turn)) entries.push(row.data)
  }
  return entries
}

/** Read local Orca chat evidence only. An incomplete empty result is NOT an inactive day. */
export async function readDiaryHistory(transport, date, { signal } = {}) {
  const [start, end] = dayBounds(date)
  const issues = new Set()
  const entries = []
  async function call(method, params) {
    signal?.throwIfAborted()
    return transport.call(method, params, { timeoutMs: 30000 })
  }
  const chats = await inventory(call, start, end, issues)
  // A long journal must not hold up the other workers. Preserve source
  // order for ties even when later sessions finish first.
  const results = []
  let next = 0
  async function worker() {
    while (next < chats.length) {
      signal?.throwIfAborted()
      const i = next++
      const [id, { label }] = chats[i]
      results[i] = await history(call, id, label, start, end, issues)
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, chats.length) }, worker))
  signal?.throwIfAborted()
  for (const rows of results) for (const entry of rows) entries.push(entry)
  entries.sort((a, b) => a.at - b.at)
  return {
    date, complete: !issues.size, issues: [...issues],
    entries: entries.map(({ at, ...entry }) => ({ time: new Date(at).toTimeString().slice(0, 8), ...entry })),
  }
}
