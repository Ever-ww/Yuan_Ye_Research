import { notePrompt } from './agent-prompt.mjs'
import { diagnose } from '../yy/diagnostics.mjs'
import { localOrca, noteCatalog, noteCommands, noteTurn } from './agent-orca.mjs'
import { validateImages } from '../orca/orca-images.cjs'
import { createNoteCreation, identity } from './agent-creation.mjs'
import { noteMcp } from './agent-mcp.mjs'
import { enabledSkills } from '../shared-skills.mjs'

const base = '/api/note/agent'
const errors = {
  missing: '请先创建「小记」Bot，再发送消息。',
  selection: '当前 Harness、模型或思考强度不可用，请重新检测小记后再选择。',
  unsupported: '当前 Orca 不支持本次图片或 Harness 切换，请升级 Orca 后再试。',
  upload: '图片未上传到 Orca，本轮尚未发送。请检查连接或更换图片。',
  image_model: '当前模型不接受图片，请切换到支持图片的模型。',
  images: '请使用 PNG、JPEG、WebP 或 GIF，最多 4 张，合计不超过 4 MiB。',
  no_session: '请先给小记发一条消息，再操作当前会话。',
  command_unavailable: '当前会话不支持此命令或参数，请核对正在使用的智能体。',
  command_unknown: '未能确认命令执行结果，请检查 Orca 的会话状态，避免重复操作。',
  ambiguous: '本机有多个叫「小记」的 Bot，请在 Orca 中保留唯一名称。',
  paused: '小记已暂停，请在 Orca 中启用。',
  unavailable: '没有找到可用的智能体，请检查 Orca 的智能体设置。',
  changed: '小记的 Bot 或智能体已改变，请新建对话。',
  context: '无法核对当前会话，请检查 Orca 的小记对话或新建对话。',
  pending: '上一轮任务仍在运行或结果尚未确认，请稍后再试。',
  agent_timeout: 'Orca 报告本轮任务已超时。',
  agent_failure: '小记任务失败或已中断，请在 Orca 中检查。',
  send: '无法确认消息是否已发送，请先检查 Orca 的小记对话。',
  transport: '与 Orca 的连接中断，任务可能仍在运行，请先核对小记对话。',
  turn: '无法核对本轮任务状态，请检查 Orca 的小记对话。',
  reply: '无法核对本轮完整回复，请检查 Orca 的小记对话。',
}

function validSelection(value) {
  return value === undefined || (value && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([key, id]) => typeof id === 'string' && (key === 'agent'
      ? /^[a-zA-Z0-9._-]{1,64}$/.test(id)
      : (key === 'model' || key === 'effort') && !!id && id.trim() === id &&
        id.length <= (key === 'model' ? 512 : 128) && !/[\p{C}\p{Zl}\p{Zp}]/u.test(id))))
}

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function readBody(req, limit = 128 * 1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return null
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    if ((size += chunk.length) > limit) return null
    chunks.push(chunk)
  }
  const body = JSON.parse(Buffer.concat(chunks).toString())
  return body && typeof body === 'object' && !Array.isArray(body) ? body : null
}

// State belongs to the Note service. Only the user-facing text is returned.
// Orca retains the native chat. We never save chat data inside the wiki.
export function createNoteAgent({ data, getTransport = localOrca, python, getPort, getAutomation, ensureMarkdown, library }) {
  let conversation = { messages: [] }
  const creation = createNoteCreation(getTransport)
  let active, configuring = false, closing = false

  function remember(role, text) {
    conversation.messages.push({ role, text, timestamp: Date.now() })
  }

  async function run(job, prompt, res) {
    const started = Date.now()
    diagnose('note', 'agent.turn.start', { live: job.live, images: job.images.length })
    try {
      job.send({ type: 'status', text: '正在连接本机 Orca…' })
      const transport = await getTransport()
      job.signal.throwIfAborted()
      const text = await noteTurn(transport, data, conversation, prompt, job)
      diagnose('note', 'agent.turn.done', { durationMs: Date.now() - started })
      remember('assistant', text)
      job.send({ type: 'done', text })
    } catch (error) {
      diagnose('note', 'agent.turn.error', { error, aborted: job.signal.aborted,
        durationMs: Date.now() - started }, job.signal.aborted ? 'warn' : 'error')
      const detail = job.signal.aborted
        ? '已请求停止，未确认结束的任务请在 Orca 中核对。'
        : Object.hasOwn(errors, error?.message) ? errors[error.message]
          : '无法连接小记，请确认本机 Orca 正在运行且有可用的智能体。'
      remember('assistant', detail)
      job.send({ type: 'error', detail })
    } finally {
      if (active === job) active = undefined
      if (!res.destroyed) res.end()
    }
  }

  async function middleware(req, res, next) {
    const route = req.url.split('?')[0]
    if (route !== base && !route.startsWith(base + '/')) return next()
    const fail = (code, detail) => json(res, code, { detail })
    const { host, origin } = req.headers
    if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host) ||
        (origin && origin !== 'http://' + host) ||
        !['same-origin', 'none', undefined].includes(req.headers['sec-fetch-site']) ||
        (req.method !== 'GET' && (!origin || req.headers['x-yy-action'] !== '1'))) {
      return fail(403, '仅允许 YY 同源访问。')
    }
    if (closing) return fail(503, '小记正在关闭。')
    if (route === base && req.method === 'GET') {
      const { messages, preference: selection } = conversation
      return json(res, 200, { messages, busy: !!active, agent: selection?.agent, model: selection?.model,
        effort: selection?.effort, live: active?.live,
        prompt: active?.prompt, status: active?.status, snapshot: active?.snapshot })
    }
    const operation = route.slice(base.length + 1)
    if (operation === 'paper-status') {
      if (req.method !== 'GET') return fail(405, '只支持查询小记状态。')
      try {
        const status = await getAutomation?.()?.paperStatus()
        if (status) return json(res, 200, status)
      } catch { /* Keep transport errors and Bot identity private. */ }
      return fail(503, '无法检测小记，请检查 Note 和 Orca。')
    }
    if (operation === 'automation' || operation === 'automation/activity') {
      const automation = getAutomation?.()
      if (!automation) return fail(503, '自动化未就绪，请检查 Note 笔记库与本地配置。')
      try {
        if (req.method === 'GET') return json(res, 200, await (operation === 'automation'
          ? automation.status() : automation.activity()))
        if (operation !== 'automation' || req.method !== 'POST') return fail(405, '不支持此操作。')
        const body = await readBody(req).catch(() => null)
        return json(res, 200, await automation.change(body))
      } catch (error) {
        diagnose('note', 'automation.change.error', { error }, 'warn')
        if (error.message === 'invalid') return fail(400, '请确认自动化操作与本地时间。')
        if (error.message === 'busy') return fail(409, '自动化正在处理，请稍后重新检测。')
        return fail(503, '无法确认自动化状态，请检查本机 Orca 和笔记库后重新检测。')
      }
    }
    if (operation === 'mcp' && req.method === 'GET') {
      return json(res, 200, await noteMcp({ getTransport, python, getPort }))
    }
    if (operation === 'catalog' && req.method === 'GET') {
      let catalog
      try { catalog = await noteCatalog(await getTransport(), ensureMarkdown) }
      catch (error) {
        diagnose('note', 'agent.catalog.error', { error }, 'warn')
        catalog = { state: 'unavailable', models: [], hint: '无法连接本机 Orca，请在插件管理中检查运行状态。' }
      }
      return json(res, 200, { ...catalog, purpose: identity, pendingDisconnect: creation.pending() })
    }
    if (req.method !== 'POST' || !['send', 'new', 'stop', 'answer', 'options', 'create', 'create/disconnect', 'mcp', 'commands'].includes(operation))
      return fail(405, '不支持此操作。')
    const body = await readBody(req, operation === 'send' ? 6 * 1024 * 1024 : undefined).catch(() => null)
    if (res.destroyed) return
    if (!body || (['new', 'stop', 'options'].includes(operation) && Object.keys(body).length))
      return fail(400, '请检查小记请求格式。')
    if (operation === 'answer') {
      if ('id' in body || !active?.answer) return fail(409, '此问题已经失效。')
      const status = await active.answer(body)
      if (status !== 'accepted') return fail(409, status === 'refused'
        ? '请检查所选选项和填写的内容。' : '无法确认提交结果，请先在 Orca 中核对。')
      return json(res, 200, { ok: true })
    }
    if (operation === 'stop') {
      active?.controller.abort()
      return json(res, 200, { ok: true })
    }
    const busy = () => fail(409, '请先等待小记完成当前任务。')
    if (operation === 'options') return json(res, 200, await creation.options())
    if (active || configuring || closing) return busy()
    if (operation === 'commands') {
      if (Object.keys(body).some(key => !['agent','command','instructions'].includes(key)) ||
          !validSelection(body.agent === undefined ? {} : { agent: body.agent }) ||
          ![undefined, 'compact', 'plan', 'default'].includes(body.command) ||
          (body.instructions !== undefined && (body.command !== 'compact' ||
            typeof body.instructions !== 'string' || body.instructions.length > 12000))) return fail(400, '请检查命令。')
      if (body.command) configuring = true
      try {
        const result = await noteCommands(await getTransport(), conversation, body)
        return json(res, 200, result)
      } catch (error) {
        return fail(409, Object.hasOwn(errors, error.message) ? errors[error.message] : '无法确认 Orca 命令状态。')
      } finally { if (body.command) configuring = false }
    }
    if (operation === 'mcp') {
      if (body.confirm !== true || !['connect', 'disconnect'].includes(body.action) || Object.keys(body).length !== 2)
        return fail(400, '请确认小记的 Note MCP 操作。')
      if (creation.pending()) return fail(409, '请先处理小记的临时配对。')
      configuring = true
      try {
        return json(res, 200, await noteMcp({ getTransport, python, getPort }, body.action))
      } finally { configuring = false }
    }
    if (operation === 'create' || operation === 'create/disconnect') {
      if (body.confirm !== true || (operation === 'create/disconnect' && Object.keys(body).length !== 1))
        return fail(400, '请先确认小记的创建或临时配对撤销操作。')
      configuring = true
      try {
        const result = await (operation === 'create' ? creation.create(body) : creation.disconnect())
        diagnose('note', 'agent.setup', { action: operation === 'create' ? 'create' : 'disconnect',
          ok: operation === 'create' ? ['created', 'existing'].includes(result.state) : !result.pendingDisconnect })
        if (result.state === 'created' || result.state === 'existing') getAutomation?.()?.refreshBot()
        return json(res, 200, result)
      } finally { configuring = false }
    }
    if (operation === 'new') {
      conversation = { messages: [] }
      return json(res, 200, { ok: true })
    }
    if (Object.keys(body).some(k => !['action', 'path', 'instruction', 'selection', 'live', 'images'].includes(k)) ||
        !validSelection(body.selection) || (body.live !== undefined && typeof body.live !== 'boolean') ||
        (body.path !== undefined && (typeof body.path !== 'string' || body.path.length > 2048)) ||
        typeof body.action !== 'string' || typeof body.instruction !== 'string' ||
        !body.instruction.isWellFormed() || body.instruction.includes('\0')) {
      return fail(400, '请检查小记的操作、笔记路径及消息。')
    }
    let images
    try { images = validateImages(body.images) } catch { return fail(400, errors.images) }
    if (images.length && (body.action !== 'chat' || /^\/(?:日记|yy-agent-diary)(?:\s|$)/i.test(body.instruction.trim())))
      return fail(400, '请单独发送图片和笔记整理命令。')
    if (images.length && !body.instruction.trim()) body.instruction = '请分析这些图片。'
    let prompt
    const current = conversation
    try {
      const skills = /^\s*\//.test(body.instruction) ? {} : await enabledSkills(library)
      prompt = await notePrompt({ ...body, data, skills, checkDiary: getAutomation?.()?.diaryActive })
    } catch (error) {
      return fail(400, error.code ? '请检查当前笔记路径。' : error.message)
    }
    if (active || configuring || closing || current !== conversation) return busy()
    if (res.destroyed) return
    const typed = body.instruction.trim()
    const slash = body.action === 'chat' && /^\/([\p{L}\p{N}_.:-]+)(?:\s|$)/u.exec(typed)
    const commandText = slash && !/^(notediscovery-markdown|日记|yy-agent-diary|yy-note-read)$/i.test(slash[1]) ? typed : undefined
    remember('user', body.action === 'chat' ? typed + (images.length ? '\n[图片 × ' + images.length + ']' : '')
      : body.action === 'wiki' ? '整理 Wiki' : '总结当前笔记')
    res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' })
    const controller = new AbortController()
    const job = {
      images, commandText,
      controller, signal: controller.signal, snapshot: '', live: body.live ?? true, selection: body.selection, ensureMarkdown,
      send(event) {
        if (!job.live && (event.type === 'delta' || event.type === 'snapshot')) return
        if (event.type === 'snapshot') job.snapshot = event.text
        if (event.type === 'delta') job.snapshot += event.text
        if (event.type === 'status') job.status = event.text
        if (event.type === 'prompt') job.prompt = event.prompt
        if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + '\n')
      },
    }
    // Navigating away must not resend, cancel or lose a native task.
    active = job
    job.finished = run(job, prompt, res)
    return job.finished
  }
  middleware.busy = () => !!active || configuring || creation.pending()
  middleware.shutdown = async () => {
    closing = true
    active?.controller.abort()
    await Promise.all([active?.finished, creation.shutdown()])
  }
  return middleware
}
