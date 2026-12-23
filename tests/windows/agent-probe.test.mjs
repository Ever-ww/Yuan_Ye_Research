import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { probeAgent } from '../../backend/src/orca/agent-probe.mjs'

const windows = { skip: process.platform !== 'win32' }
const args = ['--version']
const env = {
  SystemRoot: process.env.SystemRoot, Path: dirname(process.execPath), PATHEXT: '.EXE;.CMD;.BAT',
  ORCA_PAIRING_CODE: 'fixture-only', NODE_OPTIONS: '--not-a-real-option',
}

function fixture(t) {
  const stage = mkdtempDisposableSync(join(tmpdir(), 'yy-probe-'))
  t.after(() => stage.remove())
  const dir = join(stage.path, '测试 & (v1) ! %SystemRoot%')
  mkdirSync(dir)
  function put(name, content) {
    const file = join(dir, name)
    writeFileSync(file, content)
    return file
  }
  function shim(script) {
    put('main.cjs', script)
    return put('agent.cmd', '@echo off\r\nnode.exe "%~dp0main.cjs" %*\r\n')
  }
  return { dir, put, shim }
}

test('Windows 版本探测仅传固定参数，支持本地程序与带中文空格的 npm 包装', windows, async t => {
  const { dir, put, shim } = fixture(t)
  const source = put('probe.cs', [
    'class Probe { static int Main(string[] args) {',
    ' if (args.Length != 1 || args[0] != "--version") return 1;',
    ' System.Console.WriteLine("codex-cli 0.2.1-alpha.2"); return 0;',
    '} }',
  ].join('\n'))
  const native = join(dir, 'probe.exe')
  const csc = ['Framework64', 'Framework'].map(dir =>
    join(env.SystemRoot, 'Microsoft.NET', dir, 'v4.0.30319/csc.exe')).find(existsSync)
  execFileSync(csc, ['/nologo', '/out:' + native, source], { windowsHide: true })
  assert.equal(await probeAgent(native, args, { env }), true)
  const file = shim([
    'if (process.argv.slice(2).join() !== "--version") process.exit(1)',
    'if (process.env.ORCA_PAIRING_CODE || process.env.NODE_OPTIONS) process.exit(1)',
    'console.log("\\x1b[32m1.2.3 (Claude Code)\\x1b[0m")',
  ].join('\n'))
  assert.equal(await probeAgent(file, args, { env }), true)
  assert.equal(await probeAgent(put('other.bat', '@echo v2.0.1 1>&2\r\n'), args, { env }), true)
  assert.equal(await probeAgent(shim('console.log("notice"); console.error("grok 2.0.13 (build 1) [unified]")'),
    args, { env }), true)
  assert.equal(await probeAgent(shim('console.log("2026.10.22-27dcf5f")'), args, { env }), true)
})

test('无效路径、额外 shell 语法、失败退出及异常输出均跳过', windows, async t => {
  const { dir, put, shim } = fixture(t)
  const path = put('ok.cmd', '@echo 0.1.0\r\n')
  for (const file of ['agent', '\\\\server\\test\\app.exe', 'C:tool.cmd', path + '" & echo 0.1.1 & "other.cmd',
    join(dir, 'missing.exe'), put('bad.cmd', '@echo 1.2.3\r\n@exit /b 22\r\n'),
    put('unknown.cmd', '@echo something unexpected\r\n'), put('unknown.ps1', 'echo 1.0.0'),
    shim('console.log("1.2.3"); console.error("x".repeat(17000))')]) {
    assert.equal(await probeAgent(file, args, { env }), false)
  }
  assert.equal(await probeAgent(path, ['--version & echo 1.0.0'], { env }), false)
  assert.equal(await probeAgent(path, args, { env, signal: AbortSignal.abort() }), false)
})

async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return
    await delay(25)
  }
  assert.fail('等待隔离探测进程超时')
}

for (const action of ['超时', '取消']) {
  test('版本探测' + action + '后终止包装脚本和对应的子进程', windows, async t => {
    const { dir, shim } = fixture(t)
    const pidFile = join(dir, 'fixture.pid')
    const file = shim([
      'require("node:fs").writeFileSync(__dirname + "/fixture.pid", String(process.pid))',
      'setTimeout(() => console.log("3.2.1"), 8000)',
    ].join('\n'))
    const controller = new AbortController()
    const result = probeAgent(file, args, { env, signal: controller.signal, timeoutMs: 1500 })
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').length > 0)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    if (action === '取消') controller.abort()
    assert.equal(await result, false)
    await waitFor(() => {
      try { process.kill(pid, 0) } catch (error) { return error.code === 'ESRCH' }
      return false
    })
  })
}
