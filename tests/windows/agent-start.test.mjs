import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

test('守护进程并行等待验签和版本检查，每次只向 Orca 后台传递 PATH', {
  skip: process.platform !== 'win32', timeout: 30000,
}, async t => {
  const stage = mkdtempDisposableSync(join(realpathSync(tmpdir()), 'YY 服务 '))
  t.after(() => stage.remove())
  const root = stage.path
  const dir = join(root, 'backend/src/orca')
  const bin = join(root, '.local/bin')
  mkdirSync(dir, { recursive: true })
  mkdirSync(bin, { recursive: true })
  const source = resolve(import.meta.dirname, '../../backend/src/orca')
  for (const file of ['windows', 'agent-launch', 'agent-registry', 'agent-cache', 'agent-probe', 'agent-diagnostics']) {
    copyFileSync(join(source, file + '.mjs'), join(dir, file + '.mjs'))
  }
  // A two-way barrier: neither the stand-in signature check nor the CLI can
  // complete if the owner ever serializes them. No real Orca process or port.
  const program = join(root, 'fixture.cs')
  writeFileSync(program, [
    'using System; using System.IO; using System.Threading;',
    'class Fixture { static int Main(string[] args) {',
    '  var dir = AppDomain.CurrentDomain.BaseDirectory;',
    '  if (args.Length == 1 && args[0] == "--version") {',
    '    File.AppendAllText(dir + "calls", "1");',
    '    for (int i=0; i<120 && !File.Exists(dir + "checking"); i++) Thread.Sleep(25);',
    '    if (!File.Exists(dir + "checking")) return 10;',
    '    Console.WriteLine("codex-cli 1.2.3"); return 0;',
    '  }',
    '  File.AppendAllLines("observed", new string[] {Environment.GetEnvironmentVariable("PATH"),',
    '    String.Join(" ", args), Environment.GetEnvironmentVariable("ELECTRON_RUN_AS_NODE") ?? "unset"});',
    '  for (int i=0; i<160 && !File.Exists("received"); i++) Thread.Sleep(25);',
    '  File.WriteAllText("state", File.Exists("received") ? "ready" : "blocked"); return 0;',
    '} }',
  ].join('\n'))
  const exe = join(dir, 'stand-in.exe')
  execFileSync(join(process.env.SystemRoot, 'Microsoft.NET/Framework/v4.0.30319/csc.exe'),
    ['/nologo', '/out:' + exe, program], { windowsHide: true })
  copyFileSync(exe, join(bin, 'codex.exe'))
  const sourcePs = readFileSync(join(source, 'windows.ps1'), 'utf8')
  const fixture = [
    sourcePs.slice(0, sourcePs.indexOf('function Test-OrcaDesktop')),
    sourcePs.slice(sourcePs.indexOf('function Start-OrcaProgram'), sourcePs.indexOf('function Test-OrcaServeCommand')),
    'if ($Action -eq "release") { exit 0 }',
    'if ($Action -ne "start" -or !$AgentInput) { exit 11 }',
    '$before = $env:PATH',
    "$bin = Join-Path $env:USERPROFILE '.local\\bin'",
    "[IO.File]::WriteAllText((Join-Path $bin 'checking'), '1')",
    "for ($i=0; $i -lt 120 -and !(Test-Path (Join-Path $bin 'calls')); $i++) { Start-Sleep -Milliseconds 25 }",
    "if (!(Test-Path (Join-Path $bin 'calls'))) { exit 12 }",
    "$child = Start-OrcaProgram (Join-Path $PSScriptRoot 'stand-in.exe') -Serve",
    'if ($env:PATH -cne $before) { exit 12 }',
    'Get-OrcaInstanceId $child',
  ].join('\r\n')
  writeFileSync(join(dir, 'windows.ps1'), fixture)
  writeFileSync(join(root, 'run.mjs'), [
    "import { startOrca, stopOwnedOrca } from './backend/src/orca/windows.mjs'",
    "import assert from 'node:assert/strict'",
    "import { writeFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs'",
    "import { setTimeout as delay } from 'node:timers/promises'",
    "const dir = 'backend/src/orca/'",
    'const before = process.env.PATH',
    'for (let i = 0; i < 2; i++) {',
    '  const instance = await startOrca()',
    '  assert.ok(instance)',
    "  writeFileSync(dir+'received', 'yes')",
    "  for (let n=0; n<120 && !existsSync(dir+'state'); n++) await delay(25)",
    "  assert.equal(readFileSync(dir+'state', 'utf8'), 'ready')",
    '  await stopOwnedOrca(instance)',
    "  unlinkSync(dir+'state'); unlinkSync(dir+'received')",
    '  assert.equal(process.env.PATH, before)',
    '}',
  ].join('\n'))
  const path = join(process.env.SystemRoot, 'System32')
  await promisify(execFile)(process.execPath, ['run.mjs'], {
    cwd: root, windowsHide: true, timeout: 22000, env: {
      SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot, PATH: path,
      USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root,
      PROCESSOR_ARCHITECTURE: 'AMD64', ELECTRON_RUN_AS_NODE: '1',
    },
  })
  const row = [bin + ';' + path,
    '--serve --serve-bind 127.0.0.1 --serve-port 6768 --serve-no-pairing --serve-refuse-public', 'unset']
  assert.deepEqual(readFileSync(join(dir, 'observed'), 'utf8').trim().split(/\r?\n/), [...row, ...row])
  assert.equal(readFileSync(join(bin, 'calls'), 'utf8'), '1')
})
