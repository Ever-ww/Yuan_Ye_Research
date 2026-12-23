import { execFile, spawn } from 'node:child_process'
import { win32 } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

const system = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
const cmd = win32.join(system, 'cmd.exe')
const runtimeKeys = new Set([
  'SYSTEMROOT', 'WINDIR', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA',
  'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROCESSOR_ARCHITECTURE',
  'NVM_HOME', 'NVM_SYMLINK', 'VOLTA_HOME',
])
const version = /(?:^|[ \t])v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?(?:[ \t]+\([^)\r\n]*\))?(?:[ \t]+\[[^\]\r\n]*\])?[ \t]*$/im

// A package-manager wrapper can be waiting on node.exe. Stop only this probe's
// process tree, never a program selected by name or an externally supplied PID.
function terminate(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
  execFile(win32.join(system, 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'],
    { windowsHide: true, timeout: 1000 }, error => {
      if (error && child.exitCode === null && child.signalCode === null) child.kill()
    })
}

// The caller resolves a local file and supplies only the registry's fixed
// version arguments. Never pass through an Orca command line or a CLI response.
export async function probeAgent(file, args, { env = process.env, signal, timeoutMs = 4000 } = {}) {
  if (process.platform !== 'win32' || signal?.aborted || !(timeoutMs > 0) ||
      typeof file !== 'string' || !/^[a-z]:[\\/].*\.(?:exe|com|cmd|bat)$/i.test(file) ||
      /[:*?"<>|\x00-\x1f]/.test(file.slice(2)) || !Array.isArray(args) || !args.length ||
      !args.every(arg => typeof arg === 'string' && /^[\w.-]+$/.test(arg))) return false
  const batch = /\.(cmd|bat)$/i.test(file)
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => runtimeKeys.has(key.toUpperCase())))
  clean.ComSpec = cmd
  clean.NO_COLOR = '1'
  // Expand once inside quotes so even a literal %name% in a directory is safe.
  if (batch) clean.YY_AGENT_SHIM = file
  const argv = batch ? ['/d', '/v:off', '/s', '/c', '""%YY_AGENT_SHIM%" ' + args.join(' ') + '"'] : args
  return new Promise(resolve => {
    let child
    try {
      child = spawn(batch ? cmd : file, argv, {
        cwd: system, env: clean, windowsHide: true, windowsVerbatimArguments: batch,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch {
      return resolve(false)
    }
    let bytes = 0
    let done = false
    const output = [[], []]
    const finish = ok => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      resolve(ok)
    }
    const stop = () => {
      if (done) return
      child.stdout.destroy()
      child.stderr.destroy()
      terminate(child)
      finish(false)
    }
    const timer = setTimeout(stop, timeoutMs)
    signal?.addEventListener('abort', stop, { once: true })
    child.on('error', stop)
    for (const [index, pipe] of [child.stdout, child.stderr].entries()) {
      pipe.on('error', stop)
      pipe.on('data', chunk => {
        bytes += chunk.length
        if (bytes > 16 * 1024) return stop()
        output[index].push(chunk)
      })
    }
    child.once('close', code => {
      if (done) return
      const [out, err] = output.map(chunks => stripVTControlCharacters(Buffer.concat(chunks).toString()).trim())
      finish(code === 0 && (version.test(out) || version.test(err)))
    })
  })
}
