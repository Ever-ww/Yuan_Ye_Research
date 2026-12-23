import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { diagnose } from './diagnostics.mjs'

export const uninstallRoute = '/api/yy/uninstall'

// The renderer can only open the interactive wizard. There are no HTTP
// operations for shutdown, file selection, deletion, paths or command lines.
export function createUninstall({ root, check, stop, exit, launch = spawn, platform = process.platform }) {
  const source = existsSync(join(root,'scripts','uninstall','Wizard.cs'))
  const portable = !source && existsSync(join(root,'..','Uninstall.exe'))
  const loader = join(root, 'scripts', 'uninstall.ps1')
  const supported = platform === 'win32' && (source || portable) && existsSync(loader) && !!exit
  let active
  function open() {
    return new Promise((resolve, reject) => {
      const executable = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const env = {...process.env, YY_WIZARD_HOST:String(process.pid), YY_WIZARD_NODE:process.execPath}
      delete env.PSModulePath
      const child = launch(executable, ['-NoLogo','-NoProfile','-STA','-NonInteractive','-ExecutionPolicy','Bypass',
        '-File',loader], {
        // Detached Windows PowerShell can exit successfully before it even
        // reads -File. The script starts the independent window instead.
        windowsHide:true, cwd:process.env.SystemRoot, stdio:['pipe','pipe','ignore'],
        env,
      })
      active = child
      const lines = createInterface({input:child.stdout})
      const timer = setTimeout(() => reject(new Error('timeout')), 20000)
      let ready = false
      let pending = false
      function closed(code) {
        clearTimeout(timer)
        if (active === child) active = undefined
        if (!ready) reject(code instanceof Error ? code : Object.assign(new Error('start-failed'), {exitCode:code}))
        lines.close()
      }
      child.once('close',closed)
      child.once('error',closed)
      child.stdin.on('error',()=>{})
      // The native window inherits these private pipes. Never parse browser input here.
      lines.on('line', async line => {
        if (active !== child || pending) return
        if (line === 'OPEN') {
          ready = true
          clearTimeout(timer)
          resolve()
          return
        }
        if (!ready || !['CHECK','STOP'].includes(line)) return
        pending = true
        let result = 'ERROR'
        try {
          result = line === 'CHECK' ? await check() : await stop()
        } catch { /* leave the wizard open and block file removal */ }
        pending = false
        const finish = line === 'STOP' && result === 'OK'
        if (finish) active = undefined
        child.stdin.write(result + '\n', () => {
          if (!finish) return
          // Release the parent handles before the native wizard waits for
          // the Vite/portable process to exit. The wizard remains independent.
          lines.close()
          child.stdin.end()
          child.stdout.destroy()
          child.unref?.()
          exit()
        })
      })
    })
  }
  return async function uninstall(req,res) {
    const reply = (code, data) => {
      res.writeHead(code,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'})
      res.end(JSON.stringify(data))
    }
    const reject = (code,error) => reply(code,{error})
    const headers = req.headers
    if (req.url !== uninstallRoute || headers['transfer-encoding'] || Number(headers['content-length'] ?? 0)!==0)
      return reject(400,'卸载向导不接受参数。')
    const same = headers.origin === 'http://'+headers.host
    if (headers.origin && !same || headers['sec-fetch-site'] && headers['sec-fetch-site'] !== 'same-origin')
      return reject(403,'请在本机 YY 设置中打开。')
    if (req.method === 'GET') return reply(200,{supported,portable})
    if (req.method !== 'POST') return reject(405,'不支持此操作。')
    if (!same || headers['x-yy-action'] !== '1') return reject(403,'请在本机 YY 设置中打开。')
    if (!supported) return reject(503,'请使用 Windows 完整版或源码目录里的清理入口。')
    if (active) return reject(409,'向导已打开，请切换到本机窗口。')
    try {
      await open()
      reply(202,{opened:true})
    } catch (error) {
      diagnose('host','uninstall.open.error',{error,exitCode:error?.exitCode},'warn')
      const entry = portable ? 'Uninstall.exe' : 'Uninstall-YY.cmd'
      reject(503,error?.message === 'timeout'
        ? '尚未收到向导的启动确认。请先检查 Windows 任务栏，避免重复打开。'
        : '未能打开向导。请保存工作并退出 YY 后，双击程序目录中的 ' + entry + '。')
    }
  }
}
