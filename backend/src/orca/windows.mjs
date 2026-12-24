import { execFile, fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = fileURLToPath(new URL('../../../', import.meta.url))
const helper = fileURLToPath(new URL('./windows.ps1', import.meta.url))
const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
const options = { cwd: root, windowsHide: true }
// Store only the PID and UTC creation ticks returned by our own launcher.
const cache = join(root, '.cache')
const record = join(cache, 'orca-serve.instance')
const validInstance = /^[1-9]\d{0,9}-\d{18,19}$/
let volatileInstance
let owner
const pairCheckMs = 30000
export const pairTimeouts = Object.freeze({
  'pair-check-timeout': `配对前安全检查超过 ${pairCheckMs / 1000} 秒，还没有申请配对。请稍后重试。`,
  'pair-command-timeout': 'Orca 未及时返回配对结果。请检查本机服务后再尝试连接。',
  'pair-recheck-timeout': `配对后安全复核超过 ${pairCheckMs / 1000} 秒，未向浏览器交付链接。请稍后重新连接。`,
})
const messages = {
  unsupported: '仅支持 Windows x64 和 ARM64。',
  'detect-failed': '检测 Orca 失败，请检查 Windows PowerShell 是否可用。',
  'access-denied': 'YY 无法读取 Orca 安装目录。请用安装 Orca 的 Windows 账户启动 YY。',
  'not-installed': '未找到 Orca，请重新检测。',
  'invalid-executable': '无法验证 Orca 程序的数字签名，请检查安装来源。',
  'unverified-listener': '未能确认本机 6768 端口由已安装的 Orca 提供，请检查运行状态。',
  ...pairTimeouts,
  'pair-failed': '未能取得本机 Orca 访问链接，请检查 Orca 版本及运行状态，或使用手动配对。',
  'desktop-failed': '无法打开 Orca 桌面端，请从 Windows 开始菜单打开 Orca。',
  'desktop-running': '检测到 Orca 桌面端正在运行。',
  'desktop-close-failed': '无法确认 Orca 桌面端已退出。请检查桌面端是否有待确认的提示，YY 没有强制结束进程。',
  'start-failed': '无法启动 Orca 后台服务。请检查程序权限并重新检测。',
  'not-managed': '后台实例已变化或不属于当前 YY 项目，未执行操作。请重新检测。',
  'stop-failed': '未能确认 Orca 后台已停止。请检查运行状态。',
  'download-failed': '下载失败，请检查网络和下载目录的写入权限。',
  'invalid-installer': '未找到通过签名校验的 Orca 安装包，请重新下载。',
  'install-failed': '安装向导未完成，请重新打开安装包。',
}

function failure(code) {
  return Object.assign(new Error(messages[code]), { code })
}

// Only the detached serve owner probes CLIs. Pass the result over a private
// pipe, never as PowerShell syntax, CLI arguments or a persistent setting.
async function sendAgentPath(child) {
  if (!child.stdin) return
  const controller = new AbortController()
  const abort = () => controller.abort()
  child.once('exit', abort)
  child.stdin.on('error', abort) // Signature failure / desktop already open.
  let line = ''
  try {
    const { agentLaunchPath } = await import('./agent-launch.mjs')
    const path = await agentLaunchPath({ signal: controller.signal })
    if (path && path !== process.env.PATH) line = Buffer.from(path).toString('base64')
  } catch { /* Optional discovery must not disable the original launch. */ }
  if (!child.stdin.destroyed) child.stdin.end(line + '\n')
}

// Signature verification can take several seconds. The helper must receive
// confirmation from this still-live request after checking the exact window.
function confirmDesktopClose(child, instance, canProceed) {
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  child.stdin.on('error', () => {}) // The helper may already have exited.
  lines.once('line', line => {
    let proceed = false
    try { proceed = line === instance && canProceed() === true } catch { /* Deny on cancellation. */ }
    if (!child.stdin.destroyed) child.stdin.end(proceed ? instance + '\n' : '')
  })
}

async function invoke(action, instance, { timeoutCode = 'pair-check-timeout', canProceed, allowIdlePort } = {}) {
  if (process.platform !== 'win32') throw failure('unsupported')
  const powershell = join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // A PowerShell 7 parent can point Windows PowerShell 5.1 at incompatible
  // modules, breaking Get-AuthenticodeSignature. Let 5.1 build its own path.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'))
  try {
    const pending = run(powershell, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper, '-Action', action,
      ...(instance ? ['-Instance', instance] : []),
      ...(allowIdlePort === true ? ['-AllowIdlePort'] : []),
      ...(action === 'start' ? ['-AgentInput'] : []),
      ...(['verify','install'].includes(action) ? ['-Receipt'] : []),
    ], { ...options, env, timeout: ({ install: 0, release: 50000, 'desktop-close': 50000, 'pair-target': pairCheckMs })[action] ?? 30000 })
    if (action === 'start') void sendAgentPath(pending.child)
    if (action === 'desktop-close') confirmDesktopClose(pending.child, instance, canProceed)
    const { stdout } = await pending
    if (['detect', 'info', 'pair-target'].includes(action)) return JSON.parse(stdout)
    if (['start','verify','install','desktop-target','desktop-close'].includes(action)) return stdout.trim()
  } catch (error) {
    const code = {
      10: 'unsupported', 11: 'not-installed', 12: 'invalid-executable', 13: 'invalid-installer',
      15: 'access-denied', 16: 'not-managed', 17: 'stop-failed', 18: 'unverified-listener',
    }[error.code]
    if (action === 'desktop-close') throw failure(code ?? 'desktop-close-failed')
    if (action === 'release') throw failure(code ?? 'stop-failed')
    if (action === 'pair-target' || action === 'desktop-target') {
      throw failure(error.killed ? timeoutCode : code ?? 'unverified-listener')
    }
    throw failure(code ?? (action === 'verify' || action === 'info' ? 'detect-failed' : action + '-failed'))
  }
}

// Keep the detached serve owner and pairing paths independent of bookkeeping.
async function rememberInstallation(observation) {
  const { observeInstallations } = await import('../yy/installation.mjs')
  await observeInstallations(observation)
}

export async function detectOrca() {
  if (process.platform !== 'win32') {
    return { supported: false, installed: false, running: false, downloaded: false }
  }
  const state = await invoke('detect')
  if (state.installed) await rememberInstallation({ orcaInstalled: true })
  return state
}

export async function getOrcaDesktopInfo() {
  return invoke('info')
}

export async function openOrcaDesktop(expected) {
  if (expected !== undefined && !validInstance.test(expected)) throw failure('not-managed')
  await invoke('desktop', expected)
}

export async function inspectOrcaDesktop({ allowIdlePort = false } = {}) {
  const instanceId = await invoke('desktop-target', undefined, { allowIdlePort })
  if (!validInstance.test(instanceId)) throw failure('unverified-listener')
  return instanceId
}

export async function closeOrcaDesktop(instanceId, canProceed = () => true, { allowIdlePort = false } = {}) {
  if (typeof instanceId !== 'string' || !validInstance.test(instanceId) || !canProceed()) throw failure('not-managed')
  const result = await invoke('desktop-close', instanceId, { canProceed, allowIdlePort })
  if (result.replaceAll('\r\n', '\n') !== instanceId + '\nclosed') throw failure('desktop-close-failed')
}

export async function verifiedOrcaTarget() {
  const target = await invoke('pair-target')
  if (!validInstance.test(target?.instance) || !target.launcher) throw failure('unverified-listener')
  return target
}

export async function pairOrca(canIssue = () => true, expectedInstance) {
  if (expectedInstance !== undefined && (typeof expectedInstance !== 'string' || !validInstance.test(expectedInstance))) {
    throw failure('not-managed')
  }
  let target
  try {
    target = await verifiedOrcaTarget()
  } catch (error) {
    // A regular desktop cannot guarantee a local-only offer. Only identify
    // it here. Closing it requires a separate user-confirmed request.
    if (expectedInstance !== undefined || error.code !== 'unverified-listener' || !canIssue()) throw error
    const instanceId = await inspectOrcaDesktop()
    if (!canIssue()) throw error
    throw Object.assign(failure('desktop-running'), { instanceId })
  }
  if (expectedInstance !== undefined && target.instance !== expectedInstance) throw failure('not-managed')
  // Signature checks can take several seconds. Do not mint an offer for a departed browser.
  if (!canIssue()) throw failure('pair-failed')
  let url
  try {
    // Use the signed native companion, never PATH, a shell, or a link supplied by the web client.
    // The CLI's local selector overrides any ambient remote environment in the parent terminal.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !/^(NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE|ORCA_ENVIRONMENT|ORCA_PAIRING_CODE)$/i.test(name)))
    const { stdout } = await run(target.launcher, [
      'pair', '--environment', 'local', '--address', '127.0.0.1', '--json',
    ], { ...options, env, timeout: 12000, maxBuffer: 65536 })
    const { ok, result } = JSON.parse(stdout)
    if (ok !== true || result?.available !== true || result.scope !== 'runtime' ||
        result.endpoint !== 'ws://127.0.0.1:6768' || typeof result.pairingUrl !== 'string' ||
        !/^orca:\/\/pair\?code=[A-Za-z0-9_-]+$/.test(result.pairingUrl)) throw failure('pair-failed')
    url = result.pairingUrl
  } catch (error) {
    // Never pass through execFile's exception: both output streams may contain credentials.
    throw failure(error.killed ? 'pair-command-timeout' : 'pair-failed')
  }
  const current = await invoke('pair-target', undefined, { timeoutCode: 'pair-recheck-timeout' })
  if (current?.instance !== target.instance || current.launcher !== target.launcher) {
    throw failure('unverified-listener')
  }
  return url
}

function rememberInstance(id) {
  try {
    mkdirSync(cache, { recursive: true })
    const temp = record + '.' + process.pid + '.tmp'
    writeFileSync(temp, id, { flag: 'wx' })
    renameSync(temp, record)
    volatileInstance = undefined
  } catch {
    // Read-only installations can still manage an instance for the lifetime of YY.
    volatileInstance = id
  }
}

function recordedInstance() {
  try {
    const id = volatileInstance ?? readFileSync(record, 'utf8')
    return validInstance.test(id) ? id : null
  } catch {
    return null
  }
}

export async function identifyOrca() {
  const id = recordedInstance()
  if (!id || process.platform !== 'win32') return null
  try {
    await invoke('inspect', id)
    return id
  } catch {
    return null
  }
}

// A console close can kill the YY process without giving its JS handlers time to run.
// Start the server *inside* a detached helper. IPC disconnect and an explicit stop
// resolve the same promise, including when YY exits during the initial launch.
async function serveOwner() {
  const send = message => {
    if (process.connected) process.send(message, () => {})
  }
  let timer
  let id
  try {
    const request = new Promise(resolve => {
      process.once('disconnect', () => resolve('release'))
      process.once('message', action => resolve(action === 'stop' ? 'stop' : 'release'))
    })
    id = await invoke('start')
    if (!id) return
    if (!validInstance.test(id)) throw failure('start-failed')
    rememberInstance(id)
    send({ id, volatile: volatileInstance === id })
    // Signal zero only tests for existence. A PID is never sufficient to authorize a stop.
    const pid = Number(id.split('-')[0])
    const exited = new Promise(resolve => {
      timer = setInterval(() => {
        try { process.kill(pid, 0) } catch (error) {
          if (error.code === 'ESRCH') resolve(null)
        }
      }, 3000)
    })
    const action = await Promise.race([request, exited])
    if (!action) return
    if (recordedInstance() !== id) throw failure('not-managed')
    await invoke(action, id)
  } catch (error) {
    send({ error: error.code })
    process.exitCode = 1
  } finally {
    clearInterval(timer)
    if (process.connected) process.disconnect()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--serve-owner' && process.send) {
  process.once('message', action => {
    if (process.connected && action === 'start') void serveOwner()
    else if (process.connected) process.disconnect()
  })
}

export async function startOrca() {
  if (process.platform !== 'win32') throw failure('unsupported')
  const child = fork(fileURLToPath(import.meta.url), ['--serve-owner'], {
    ...options, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [],
  })
  return new Promise((resolve, reject) => {
    let id
    let error
    const finished = new Promise(done => {
      child.once('error', () => { error = id ? 'stop-failed' : 'start-failed' })
      child.once('close', code => {
        if (code !== 0) error ??= id ? 'stop-failed' : 'start-failed'
        if (!id && error) reject(failure(error))
        else resolve(id)
        done(error)
      })
    })
    child.on('message', message => {
      if (message.error && Object.hasOwn(messages, message.error)) error = message.error
      if (id || !validInstance.test(message.id)) return
      id = message.id
      volatileInstance = message.volatile ? id : undefined
      owner = { id, child, finished }
      // Parent shutdown is allowed to close the IPC channel naturally.
      child.unref()
      child.channel?.unref()
      resolve(id)
    })
    child.send('start')
  })
}

async function stopInstance(expected, ownedOnly) {
  const id = recordedInstance()
  if (!id || expected !== id || (ownedOnly && owner?.id !== id)) throw failure('not-managed')
  if (owner?.id === id) {
    const current = owner
    if (!current.requested && current.child.connected) {
      current.requested = true
      current.child.ref()
      current.child.channel?.ref()
      current.child.send(ownedOnly ? 'release' : 'stop', () => {})
    }
    const error = await current.finished
    if (owner === current) owner = undefined
    if (error) throw failure(error)
  } else {
    // Explicitly confirmed manual operation on an instance from a previous run.
    await invoke('stop', id)
  }
  if (volatileInstance === id) volatileInstance = undefined
}

export function stopOrca(expected) {
  return stopInstance(expected, false)
}

export function stopOwnedOrca(expected) {
  return stopInstance(expected, true)
}

// Measure only this invocation's random partial file. The locations in GitHub
// redirects can contain signed URLs: consume lines in memory and keep only the
// positive Content-Length of the final 200 response. Never log the pipe.
async function transferInstaller(report) {
  const child = spawn(join(system, 'cmd.exe'), ['/d', '/c', '.\\download-orca.cmd', '--for-workspace'], {
    ...options, env: { ...process.env, YY_ORCA_WATCH_DOWNLOAD: '1' }, stdio: ['ignore', 'pipe', 'ignore'],
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let partial, successful, sampling = false
  let progress = { phase: 'downloading', received: 0, total: null }
  report(progress)
  lines.on('line', line => {
    const file = /^YY_PART ((?:YY-\d+-\d+-)?orca-windows-setup(?:-arm64)?\.exe\.\d+-\d+\.part)$/.exec(line)
    if (file && !partial && process.env.USERPROFILE) {
      partial = join(process.env.USERPROFILE, 'Downloads', file[1])
    } else if (line === 'YY_RETRY' || /^HTTP\/[\d.]+ \d{3}\b/i.test(line)) {
      successful = /^HTTP\/[\d.]+ 200\b/i.test(line)
      progress = { phase: line === 'YY_RETRY' ? 'retrying' : 'downloading', received: 0, total: null }
      report(progress)
    } else if (successful && /^content-length:\s*\d+\s*$/i.test(line)) {
      const size = Number(line.slice(line.indexOf(':') + 1))
      if (Number.isSafeInteger(size) && size > 0) {
        progress.total = size
        report(progress)
      }
    }
  })
  const timer = setInterval(async () => {
    if (!partial || sampling) return
    const current = progress
    sampling = true
    // The partial file may not exist yet or may already have been renamed.
    const stat = await lstat(partial).catch(() => null)
    sampling = false
    if (current === progress && stat?.isFile()) {
      current.received = stat.size
      if (stat.size > 0) current.phase = 'downloading'
      report(current)
    }
  }, 400)
  let completed
  try {
    const [code] = await once(child, 'close')
    if (code !== 0) throw failure('download-failed')
    completed = progress
  } finally {
    clearInterval(timer)
    lines.close()
    progress = null
  }
  // The final write and rename can occur between samples. Read the completed
  // size even for a chunked response.
  const path = partial?.replace(/\.\d+-\d+\.part$/, '')
  const file = path && await lstat(path, { bigint: true }).catch(() => null)
  report({ phase: 'verifying', received: file?.isFile() ? Number(file.size) : completed.received, total: completed.total })
  if (file?.isFile()) return { fileName: basename(path), before: file }
}

export async function downloadOrca(report = () => {}) {
  try {
    await invoke('verify')
    return
  } catch (error) {
    if (error.code !== 'invalid-installer') throw error
  }
  // Keep the batch command constant, including when the project path contains spaces.
  let download
  try {
    download = await transferInstaller(report)
  } catch {
    throw failure('download-failed')
  }
  const verified = await invoke('verify')
  if (download && verified === download.fileName) await rememberInstallation({ download })
}

export async function installOrca() {
  const orcaSource = await invoke('install')
  await rememberInstallation({ orcaSource })
}
