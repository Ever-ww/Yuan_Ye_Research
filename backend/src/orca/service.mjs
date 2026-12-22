import { setTimeout as delay } from 'node:timers/promises'
import { probeOrca } from './status.mjs'
import { diagnose } from '../yy/diagnostics.mjs'
import { inspectAgentCommands } from './agent-diagnostics.mjs'
import {
  detectOrca, downloadOrca, getOrcaDesktopInfo, identifyOrca, installOrca, openOrcaDesktop, startOrca, stopOrca,
  stopOwnedOrca, pairOrca, pairTimeouts,
} from './windows.mjs'

const actions = { start: startOrca, download: downloadOrca, install: installOrca, stop: stopOrca }
const desktopErrors = new Map([
  ['unverified-listener', '无法确认 Orca 只监听本机。一键配对需要由 YY 启动的后台。若在使用桌面端，请用 Orca 的「此电脑」链接手动配对。'],
  ['pair-failed', '未取得本机访问链接。请检查 Orca 版本及运行状态，或在下方手动配对。'],
  ['access-denied', '请使用安装 Orca 的 Windows 账户启动 YY。'],
  ['unsupported', '桌面端管理支持 Windows x64 和 ARM64。'],
  ['invalid-executable', '无法验证 Orca 桌面端的数字签名，请检查安装来源。'],
  ['not-installed', '未找到 Orca 桌面端，请先安装。'],
])
const fallback = {
  start: 'Orca 后台服务未就绪。请检查本机 6768 端口是否被占用，然后重新检测。',
  stop: '未能确认 Orca 已停止，请重新检测。',
  download: '下载失败，请检查网络连接后重试。',
  install: '安装程序未能完成，请重试。',
  detect: '无法检查本机 Orca，请重试。',
}

function reply(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }).end(JSON.stringify(body))
}

// Accept only the native full-runtime offer for this machine. Never use the
// CLI's browser URL as a redirect target or forward arbitrary CLI output.
function validLocalPairing(value) {
  if (typeof value !== 'string' || value.length > 16384) return false
  const match = /^orca:\/\/pair\?code=([a-zA-Z0-9_-]+)$/.exec(value)
  if (!match) return false
  try {
    const bytes = Buffer.from(match[1], 'base64url')
    if (bytes.toString('base64url') !== match[1]) return false
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    return data?.v === 2 && data.scope === 'runtime' && data.endpoint === 'ws://127.0.0.1:6768' &&
      typeof data.deviceToken === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(data.deviceToken) &&
      typeof data.publicKeyB64 === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(data.publicKeyB64)
  } catch { return false }
}

export function createOrcaService({
  probe = probeOrca, detect = detectOrca, commands = actions, identify = identifyOrca,
  desktopInfo = getOrcaDesktopInfo, inspectAgents = inspectAgentCommands, openDesktop = openOrcaDesktop,
  stopOwned = stopOwnedOrca, pair = pairOrca,
} = {}) {
  let operation = null
  let displayedInstance
  let target
  let error
  let stopError = false
  let pendingScan
  let transferState
  let downloadProgress
  let pendingDiagnostics
  let openingDesktop = false
  let pairing = false
  const lifetime = new AbortController()
  const { signal } = lifetime
  let owned
  let processChange
  let shutdownTask

  // Only a successful launch here conveys ownership. Discovering an instance
  // through status or a previous session's record never authorizes automatic stop.
  async function launch() {
    const id = await commands.start()
    if (id) owned = { id, stopping: false }
  }

  async function stop(instance) {
    if (instance === owned?.id) owned.stopping = true
    await commands.stop(instance)
    if (instance === owned?.id) owned = undefined
  }

  async function shutdown() {
    lifetime.abort()
    // Let an issued launch/stop settle, without waiting for setup wizards,
    // HTTP readiness or an inspection that cannot start new work after abort.
    if (processChange) await Promise.allSettled([processChange])
    if (!owned) return
    // An unconfirmed manual stop must not be retried on exit.
    if (owned.stopping) throw new Error(fallback.stop)
    try {
      await stopOwned(owned.id)
      diagnose('orca', 'owned.stop')
    } catch (error) {
      diagnose('orca', 'owned.stop.error', { error }, 'error')
      throw new Error(fallback.stop)
    }
  }

  // Read local settings only when requested. Never let a failed version check hide a bad command.
  async function diagnostics() {
    const [app, agents] = await Promise.allSettled([desktopInfo(), inspectAgents()])
    const desktop = app.status === 'fulfilled' ? app.value : {
      installed: null, version: null, error: desktopErrors.get(app.reason?.code) ?? '无法检测 Orca 桌面端，请重新检测。',
    }
    const result = agents.status === 'fulfilled' ? agents.value : { profile: 'unavailable', agents: [] }
    if (app.status === 'rejected') diagnose('orca', 'desktop.inspect.error', { error: app.reason }, 'warn')
    if (agents.status === 'rejected') diagnose('orca', 'agents.inspect.error', { error: agents.reason }, 'warn')
    diagnose('orca', 'diagnostics.done', { installed: desktop.installed, count: result.agents?.length })
    return { desktop, profile: result.profile, agents: result.agents }
  }

  async function scan() {
    if (await probe()) {
      return { available: true, installed: true, running: true, downloaded: false, supported: true }
    }
    signal.throwIfAborted()
    // Keep probing the web entry but avoid launching PowerShell on every download progress poll.
    if (transferState) return transferState
    return { available: false, ...await detect() }
  }

  function inspect() {
    pendingScan ??= scan().finally(() => { pendingScan = undefined })
    return pendingScan
  }

  async function run(action, instance) {
    const started = Date.now()
    diagnose('orca', 'operation.start', { action })
    operation = action
    if (action === 'download') downloadProgress = { phase: 'preparing', received: 0, total: null }
    target = instance
    displayedInstance = undefined
    error = undefined
    stopError = false
    let step = action
    try {
      let state = await inspect()
      diagnose('orca', 'operation.inspect', { action, installed: state.installed, available: state.available,
        running: state.running, supported: state.supported, downloaded: state.downloaded })
      signal.throwIfAborted()
      if (instance) {
        // The Windows helper rechecks launch ownership and the listener before stopping it.
        step = 'stop'
        if (!state.available) throw new Error('Unavailable')
        processChange = stop(instance)
        await processChange
        signal.throwIfAborted()
        if (await probe()) throw new Error('Listener still running')
        if (action === 'stop' || signal.aborted) return
        step = 'start'
        state = await scan()
        if (state.available || state.running || !state.installed || !state.supported) {
          throw new Error('Cannot safely restart')
        }
      }
      if (signal.aborted || state.available || !state.supported) return
      if (step === 'start' && (!state.installed || state.running)) return
      if (action === 'download' && (state.installed || state.downloaded)) return
      if (action === 'install' && (state.installed || !state.downloaded)) return
      if (step === 'start') {
        processChange = launch()
        await processChange
        // A launch can return before Electron has bound its local HTTP listener.
        const deadline = Date.now() + 30000
        while (Date.now() < deadline) {
          await delay(1000, undefined, { signal })
          if (await probe()) return
        }
        if (!signal.aborted && !await probe()) {
          error = fallback.start
          diagnose('orca', 'operation.timeout', { action: step, port: 6768 }, 'error')
        }
      } else {
        transferState = state
        if (step === 'download') {
          // Only this task's measurements belong in its public status. Never
          // copy child process output, request headers or local paths.
          const current = downloadProgress
          await commands.download(({ phase, received, total }) => {
            Object.assign(current, { phase, received, total })
          })
        } else {
          await commands.install()
        }
      }
    } catch (cause) {
      if (signal.aborted) return
      diagnose('orca', 'operation.error', { action: step, error: cause }, 'error')
      stopError = step === 'stop'
      error = ['not-managed', 'stop-failed', 'unsupported', 'access-denied', 'not-installed', 'invalid-executable', 'invalid-installer',
        'download-failed', 'install-failed', 'start-failed', 'detect-failed'].includes(cause.code)
        ? cause.message : fallback[step]
    } finally {
      diagnose('orca', 'operation.done', { action, durationMs: Date.now() - started,
        ok: !error && !signal.aborted, owned: !!owned, aborted: signal.aborted }, error ? 'error' : 'info')
      processChange = undefined
      transferState = undefined
      downloadProgress = undefined
      target = undefined
      operation = null
    }
  }

  async function service(request, response, next) {
    const route = request.url.split('?')[0]
    if (!route.startsWith('/api/orca/')) return next()
    const action = route.slice('/api/orca/'.length)
    const host = request.headers.host
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) return reply(response, 403, { error: '仅限本机访问。' })
    if (signal.aborted) return reply(response, 503, { error: 'YY 正在关闭。' })
    if (action === 'status') {
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET')
        return reply(response, 405, { error: '请使用 GET 请求。' })
      }
      try {
        const state = await inspect()
        if (state.available && !stopError) error = undefined
        const management = {}
        if (new URLSearchParams(request.url.split('?')[1]).get('manage') === '1') {
          const instance = state.available && !signal.aborted && !operation && !openingDesktop ? await identify() : null
          displayedInstance = signal.aborted || operation || openingDesktop ? null : instance
          management.canStop = Boolean(displayedInstance)
          if (displayedInstance) {
            management.instanceId = displayedInstance
            if (owned?.id === displayedInstance && !owned.stopping) management.ownedBySession = true
          }
        }
        return reply(response, 200, { ...state, ...management, operation, downloadProgress, error })
      } catch (cause) {
        diagnose('orca', 'status.error', { error: cause }, 'error')
        if (cause.code === 'access-denied') {
          return reply(response, 503, { code: cause.code, error: cause.message })
        }
        return reply(response, 503, { error: fallback.detect })
      }
    }
    if (!['restart', 'diagnostics', 'desktop', 'pair'].includes(action) && !Object.hasOwn(actions, action)) {
      return reply(response, 404, { error: '未知操作。' })
    }
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST')
      return reply(response, 405, { error: '请使用 POST 请求。' })
    }
    if (request.headers.origin !== 'http://' + host || request.headers['x-yy-action'] !== '1') {
      return reply(response, 403, { error: '请从本机 YY 工作台操作。' })
    }
    if (action === 'diagnostics') {
      pendingDiagnostics ??= diagnostics().finally(() => { pendingDiagnostics = undefined })
      return reply(response, 200, await pendingDiagnostics)
    }
    if (pairing || openingDesktop || operation && operation !== action) {
      return reply(response, 409, { error: '请等待当前操作完成。' })
    }
    if (action === 'pair') {
      const headers = request.headers
      if (headers['sec-fetch-site'] && headers['sec-fetch-site'] !== 'same-origin') {
        return reply(response, 403, { error: '请从本机 YY 工作台操作。' })
      }
      if (request.url !== route || headers['transfer-encoding'] || Number(headers['content-length'] ?? 0) !== 0) {
        return reply(response, 400, { error: '本机配对不接受参数。' })
      }
      // Never share a pending offer between callers, retry issuance, or store it in status.
      pairing = true
      try {
        if (!await probe()) return reply(response, 409, { error: '请先启动本机 Orca，等待网页就绪。' })
        if (response.destroyed) return
        if (signal.aborted) return reply(response, 503, { error: 'YY 正在关闭。' })
        const offer = await pair(() => !signal.aborted && !response.destroyed)
        if (response.destroyed) return
        if (signal.aborted) return reply(response, 503, { error: 'YY 正在关闭。' })
        if (!validLocalPairing(offer)) {
          diagnose('orca', 'pair.invalid', {}, 'warn')
          return reply(response, 502, { error: '未获得本机 6768 的有效配对链接。请检查 Orca 版本和运行地址。' })
        }
        diagnose('orca', 'pair.issued')
        return reply(response, 200, { ok: true, pairing: offer })
      } catch (cause) {
        diagnose('orca', 'pair.error', { error: cause }, 'error')
        if (response.destroyed) return
        if (Object.hasOwn(pairTimeouts, cause?.code)) {
          return reply(response, 504, { code: cause.code, error: pairTimeouts[cause.code] })
        }
        const problem = desktopErrors.get(cause?.code) ??
          '无法完成本机配对。请确认 YY 和 Orca 由同一 Windows 账户运行，也可以在下方使用访问链接。'
        return reply(response, 503, { error: problem })
      } finally {
        pairing = false
      }
    }
    if (action === 'desktop') {
      openingDesktop = true
      displayedInstance = null
      try {
        await openDesktop()
        return reply(response, 200, { ok: true })
      } catch (cause) {
        diagnose('orca', 'desktop.open.error', { error: cause }, 'error')
        return reply(response, 503, { error: desktopErrors.get(cause?.code) ?? '无法打开 Orca 桌面端，请从开始菜单打开。' })
      } finally {
        openingDesktop = false
      }
    }
    let instance
    if (action === 'stop' || action === 'restart') {
      instance = operation ? target : displayedInstance
      if (!instance || request.headers['x-yy-instance'] !== instance) {
        return reply(response, 409, { error: '服务实例已变化或无法由 YY 管理，请重新检测。' })
      }
    }
    if (!operation) void run(action, instance)
    return reply(response, 202, { ok: true })
  }
  service.serviceName = 'orca'
  service.uninstallStatus = () => operation || pairing || openingDesktop || processChange ? 'BUSY' : 'OK'
  service.shutdown = () => (shutdownTask ??= shutdown())
  return service
}
