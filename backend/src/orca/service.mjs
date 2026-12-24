import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { probeOrca } from './status.mjs'
import { diagnose } from '../yy/diagnostics.mjs'
import { inspectAgentCommands } from './agent-diagnostics.mjs'
import {
  detectOrca, downloadOrca, getOrcaDesktopInfo, identifyOrca, installOrca, openOrcaDesktop, startOrca, stopOrca,
  stopOwnedOrca, pairOrca, pairTimeouts, inspectOrcaDesktop, closeOrcaDesktop,
} from './windows.mjs'

const actions = { start: startOrca, download: downloadOrca, install: installOrca, stop: stopOrca }
const confirmationLifetime = 120000
const desktopErrors = new Map([
  ['desktop-close-failed', '未能确认 Orca 桌面端已正常退出。请检查窗口中的保存或退出提示，再重新连接。'],
  ['not-managed', 'Orca 实例已变化，未打开新窗口。请重新检测。'],
  ['start-failed', '无法启动 Orca 后台。请检查本机 6768 端口和程序权限后重试。'],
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
  stopOwned = stopOwnedOrca, pair = pairOrca, inspectDesktop = inspectOrcaDesktop, closeDesktop = closeOrcaDesktop,
} = {}) {
  let operation = null
  let displayedInstance
  let managementEpoch = 0
  let target
  let error
  let stopError = false
  let pendingScan
  let transferState
  let downloadProgress
  let pendingDiagnostics
  let pairing = false
  let desktopConfirmation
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
    return id
  }

  // Electron may return from launch before binding its local HTTP listener.
  async function waitForWeb() {
    const deadline = Date.now() + 30000
    signal.throwIfAborted()
    while (!await probe()) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        diagnose('orca', 'operation.timeout', { action: 'start', port: 6768 }, 'error')
        return false
      }
      await delay(Math.min(1000, remaining), undefined, { signal })
    }
    signal.throwIfAborted()
    return true
  }

  async function activateDesktop() {
    // Orca owns a single profile. A running desktop or web host only needs
    // activation. Never replace its process or change its network settings.
    const state = await scan()
    signal.throwIfAborted()
    if (state.available || state.running) {
      processChange = openDesktop()
    } else {
      if (!state.supported) return desktopErrors.get('unsupported')
      if (!state.installed) return desktopErrors.get('not-installed')
      processChange = launch()
      const id = await processChange
      if (!id || !await waitForWeb()) return fallback.start
      if (await identify() !== id) return '无法确认 6768 端口由刚启动的 Orca 后台提供，未打开窗口。请重新检测。'
      signal.throwIfAborted()
      // The platform adapter verifies this instance again immediately before
      // asking it to show its window. No retry if another launch wins the race.
      processChange = openDesktop(id)
    }
    await processChange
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
    desktopConfirmation = undefined
    if (action === 'download') downloadProgress = { phase: 'preparing', received: 0, total: null }
    target = instance
    managementEpoch++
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
        if (!await waitForWeb()) error = fallback.start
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
        const epoch = managementEpoch
        const state = await inspect()
        if (state.available && !stopError) error = undefined
        const management = {}
        if (new URLSearchParams(request.url.split('?')[1]).get('manage') === '1') {
          const instance = state.available && !signal.aborted && !operation && epoch === managementEpoch ? await identify() : null
          // A slow signature check must not re-enable an old Stop button
          // after an intervening desktop activation or service change.
          if (epoch === managementEpoch) displayedInstance = signal.aborted || operation ? null : instance
          management.canStop = epoch === managementEpoch && Boolean(displayedInstance)
          if (management.canStop) {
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
    const switching = action === 'switch-and-pair'
    if (!switching && !['restart', 'diagnostics', 'desktop', 'pair'].includes(action) && !Object.hasOwn(actions, action)) {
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
    if (pairing || operation && (operation !== action || action === 'desktop')) {
      return reply(response, 409, { error: '请等待当前操作完成。' })
    }
    if (action === 'pair' || switching) {
      const headers = request.headers
      if (headers['sec-fetch-site'] && headers['sec-fetch-site'] !== 'same-origin') {
        return reply(response, 403, { error: '请从本机 YY 工作台操作。' })
      }
      if (request.url !== route || headers['transfer-encoding'] || Number(headers['content-length'] ?? 0) !== 0) {
        return reply(response, 400, { error: '本机配对不接受参数。' })
      }
      // The browser confirms only the last verified desktop, never a supplied PID.
      const confirmation = desktopConfirmation
      if (switching && (!confirmation || confirmation.host !== host ||
          headers['x-yy-confirmation'] !== confirmation.id || performance.now() >= confirmation.expires)) {
        return reply(response, 409, { error: '切换确认已失效，请重新点击「连接本机 Orca」。' })
      }
      desktopConfirmation = undefined
      if (switching) {
        operation = action
        managementEpoch++
        displayedInstance = undefined
        error = undefined
        stopError = false
      }
      // Never share a pending offer between callers, retry issuance, or store it in status.
      pairing = true
      const active = () => !signal.aborted && !response.destroyed
      function askToSwitch(instanceId, allowIdlePort = false) {
        if (response.destroyed) return
        if (signal.aborted) return reply(response, 503, { error: 'YY 正在关闭。' })
        desktopConfirmation = { id: randomUUID(), host, instanceId, allowIdlePort,
          expires: performance.now() + confirmationLifetime }
        return reply(response, 409, { code: 'desktop-running',
          confirmId: desktopConfirmation.id, error: '检测到 Orca 桌面端正在运行。请确认是否切换到后台并配对。' })
      }
      let stage = switching ? 'close' : 'pair'
      try {
        let expected
        if (switching) {
          if (!active()) return
          processChange = closeDesktop(confirmation.instanceId, active, { allowIdlePort: confirmation.allowIdlePort })
          await processChange
          signal.throwIfAborted()
          if (response.destroyed) return
          stage = 'start'
          processChange = launch()
          expected = await processChange
          signal.throwIfAborted()
          if (response.destroyed) return
          if (!expected || !await waitForWeb()) return reply(response, 503, { error: fallback.start })
          if (response.destroyed) return
          if (await identify() !== expected) {
            return reply(response, 409, { error: '未能确认刚启动的 Orca 后台，已取消配对。请重新检测。' })
          }
          stage = 'pair'
        } else {
          const state = await scan()
          signal.throwIfAborted()
          if (response.destroyed) return
          if (!state.available) {
            if (!state.running || !state.supported || !state.installed) {
              return reply(response, 409, { error: '未检测到可连接的 Orca，请重新检测运行状态。' })
            }
            // The desktop may use another port. This only verifies a switch
            // target. Never run the pairing CLI without the fixed Web host.
            stage = 'inspect-desktop'
            const instanceId = await inspectDesktop({ allowIdlePort: true })
            return askToSwitch(instanceId, true)
          }
        }
        if (response.destroyed) return
        if (signal.aborted) return reply(response, 503, { error: 'YY 正在关闭。' })
        const offer = await pair(active, expected)
        if (response.destroyed) return
        if (signal.aborted) return reply(response, 503, { error: 'YY 正在关闭。' })
        if (!validLocalPairing(offer)) {
          diagnose('orca', 'pair.invalid', {}, 'warn')
          return reply(response, 502, { error: '未获得本机 6768 的有效配对链接。请检查 Orca 版本和运行地址。' })
        }
        diagnose('orca', 'pair.issued')
        return reply(response, 200, { ok: true, pairing: offer })
      } catch (cause) {
        if (response.destroyed) return
        if (signal.aborted) return reply(response, 503, { error: 'YY 正在关闭。' })
        if (!switching && stage === 'pair' && cause?.code === 'desktop-running' && cause.instanceId) {
          return askToSwitch(cause.instanceId)
        }
        diagnose('orca', 'pair.error', { action, error: cause }, 'error')
        if (stage === 'inspect-desktop' && cause?.code === 'unverified-listener') {
          return reply(response, 409, { error: '无法核实桌面窗口或 6768 端口归属，未关闭窗口。请检查端口占用，或保存工作后自行退出 Orca 再重新检测。' })
        }
        if (switching && ['not-managed', 'unverified-listener'].includes(cause?.code)) {
          return reply(response, 409, { error: 'Orca 实例或端口状态已变化，已取消配对。请重新检测。' })
        }
        if (Object.hasOwn(pairTimeouts, cause?.code)) {
          return reply(response, 504, { code: cause.code, error: pairTimeouts[cause.code] })
        }
        const problem = desktopErrors.get(cause?.code) ?? (stage === 'close' ? desktopErrors.get('desktop-close-failed')
          : stage === 'start' ? fallback.start : '无法完成本机配对。请确认 YY 和 Orca 由同一 Windows 账户运行，也可以在下方使用访问链接。')
        return reply(response, 503, { error: problem })
      } finally {
        pairing = false
        if (switching) {
          processChange = undefined
          operation = null
        }
      }
    }
    if (action === 'desktop') {
      desktopConfirmation = undefined
      operation = 'desktop'
      managementEpoch++
      displayedInstance = null
      try {
        const problem = await activateDesktop()
        if (response.destroyed) return
        if (signal.aborted) return reply(response, 503, { error: 'YY 正在关闭。' })
        if (problem) return reply(response, 503, { error: problem })
        return reply(response, 200, { ok: true })
      } catch (cause) {
        if (response.destroyed) return
        if (signal.aborted) return reply(response, 503, { error: 'YY 正在关闭。' })
        diagnose('orca', 'desktop.open.error', { error: cause }, 'error')
        if (cause?.code === 'unverified-listener') {
          return reply(response, 503, { error: '未能确认本机 Orca 实例，请检查 6768 端口后重新检测。' })
        }
        return reply(response, 503, { error: desktopErrors.get(cause?.code) ?? '无法打开 Orca 桌面端，请从开始菜单打开。' })
      } finally {
        processChange = undefined
        operation = null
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
  service.uninstallStatus = () => operation || pairing || processChange ? 'BUSY' : 'OK'
  service.shutdown = () => (shutdownTask ??= shutdown())
  return service
}
