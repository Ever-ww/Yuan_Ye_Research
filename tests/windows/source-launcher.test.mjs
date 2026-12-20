import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync,
  realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

test('Windows 源码启动只在需要时下载 uv，校验压缩包和缓存，隔离两组 Python 依赖', {
  skip: process.platform !== 'win32', timeout: 110000,
}, t => {
  const temp = realpathSync(tmpdir())
  const stage = mkdtempDisposableSync(join(temp, 'YY launcher-'))
  assert.equal(dirname(realpathSync(stage.path)), temp)
  t.after(() => stage.remove())
  const file = name => join(stage.path, name)
  const put = (name, content) => {
    mkdirSync(dirname(file(name)), { recursive: true })
    writeFileSync(file(name), content)
  }
  const read = name => readFileSync(file(name), 'utf8')
  const digest = name => createHash('sha256').update(readFileSync(file(name))).digest('hex')
  const source = name => new URL('../../' + name, import.meta.url)
  const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const options = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass']
  put('archive/uv.exe', 'inert placeholder')
  execFileSync(shell, [...options, '-Command', 'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
    '[IO.Compression.ZipFile]::CreateFromDirectory("archive", "test.zip")'], { cwd: stage.path, windowsHide: true })

  // Use a project-local Node, no Node/Python/uv on PATH, and never launch the real workspace.
  put('runtime/npm.cmd', [
    '@echo off', 'echo %*>>npm.log',
    'if "%1"=="ci" (',
    '  for %%G in (vite typescript sirv) do (mkdir node_modules\\%%G & echo {}>node_modules\\%%G\\package.json)',
    '  echo {}>node_modules\\.package-lock.json', ')',
    'if "%1"=="run" (mkdir dist & echo ready>dist\\index.html)', 'exit /b 0',
  ].join('\r\n'))
  copyFileSync(process.execPath, file('runtime/node.exe'))
  for (const name of ['package.json', 'package-lock.json', 'frontend/index.html', 'frontend/tsconfig.json',
    'frontend/src/entry.ts', 'vite.config.mjs', 'backend/src/note/scripts/vendor_lock.json']) put(name, '{}')
  for (const name of ['backend/requirements.txt', 'backend/src/note/requirements.txt']) put(name, 'dummy==1.0')
  put('scripts/launch-yy.mjs', 'throw Error("setup must not start services")')
  for (const name of ['scripts/python-runtime.mjs', 'scripts/setup-read.mjs', 'scripts/setup-note.mjs']) {
    copyFileSync(source(name), file(name))
  }
  // Exercise real staging and verification against a tiny, offline fixture.
  const script = readFileSync(source('scripts/start-yy.ps1'), 'utf8')
  put('scripts/start-yy.ps1', script
    .replace('4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f', digest('test.zip'))
    .replace('6f6a56ca3972fb9cee588969bb47ae8578c8a19e484eb3cb6bea3aeaca8f4646', digest('archive/uv.exe')))
  put('start.ps1', `
    function Invoke-WebRequest {
      param([switch]$UseBasicParsing, $Uri, $OutFile, $TimeoutSec)
      Add-Content -LiteralPath 'attempts.log' -Value $Uri -Encoding ASCII
      if ($env:FIXTURE_BAD_ZIP) { Set-Content -LiteralPath $OutFile -Value broken; return }
      if (!(Test-Path -LiteralPath 'retry')) { Set-Content -LiteralPath 'retry' -Value 1; throw 'temporary' }
      Copy-Item -LiteralPath 'test.zip' -Destination $OutFile
    }
    & "$PSScriptRoot\\scripts\\start-yy.ps1"
    exit $LASTEXITCODE
  `)
  // Mock only the interpreter and uv subprocesses. The setup scripts, CLI arguments,
  // marker files and Windows PowerShell entrypoint are the real ones.
  put('subprocess.cjs', `
    const fs = require('node:fs'), p = require('node:path'), assert = require('node:assert/strict')
    const child = require('node:child_process')
    child.spawnSync = (cmd, args) => {
      if (cmd.endsWith('uv.exe')) {
        assert.equal(cmd, p.resolve('.cache/uv-0.14.0-x86_64/uv.exe'))
        assert.equal(process.env.UV_PYTHON_INSTALL_DIR, p.resolve('.cache/python'))
        assert.equal(process.env.UV_CACHE_DIR, p.resolve('.cache/uv'))
        assert.equal(process.env.UV_PYTHON_INSTALL_REGISTRY, '0')
        assert.equal(process.env.UV_PYTHON_INSTALL_BIN, '0')
        fs.appendFileSync('uv.log', JSON.stringify(args) + '\\n')
        if (args[0] === 'python') {
          assert.ok(args.includes('--no-registry') && args.includes('--no-bin'))
        } else if (args[0] === 'venv') {
          assert.ok(args.includes('--managed-python') && args.includes('--no-python-downloads'))
          const root = args.at(-1)
          fs.mkdirSync(p.join(root,'Scripts'),{recursive:true})
          fs.writeFileSync(p.join(root,'Scripts/python.exe'),'placeholder')
          fs.writeFileSync(p.join(root,'pyvenv.cfg'),'home = local')
        } else {
          assert.equal(args[0], 'pip')
          fs.writeFileSync(args[args.indexOf('--python') + 1] + '.installed', '1')
        }
        return {status:0}
      }
      assert.ok(cmd.endsWith('python.exe'))
      return {status:args.includes('fastapi') && !fs.existsSync(cmd + '.installed') ? 1 : 0}
    }
    require('node:module').syncBuiltinESMExports()
  `)
  function prepare(bad = '') {
    const result = spawnSync(shell, [...options, '-File', file('start.ps1')], {
      cwd: stage.path, windowsHide: true, timeout: 26000, encoding: 'utf8',
      env: { ...process.env, PATH: join(process.env.SystemRoot, 'System32'), PROCESSOR_ARCHITEW6432: 'AMD64',
        NODE_OPTIONS: '--require=./subprocess.cjs', YY_SETUP_ONLY: '1', FIXTURE_BAD_ZIP: bad },
    })
    assert.ifError(result.error)
    return result
  }
  const uv = '.cache/uv-0.14.0-x86_64/uv.exe'
  assert.equal(prepare('bad').status, 1)
  assert.ok(!existsSync(file(uv)) && !existsSync(file('uv.log')))
  const installed = prepare()
  assert.equal(installed.status, 0, installed.stdout + installed.stderr)
  assert.ok(read('npm.log').startsWith('ci --include=dev'))
  assert.ok(existsSync(file('.venv/yy-read-installed')) && existsSync(file('.venv-note/yy-note-installed')))
  const count = () => read('attempts.log').trim().split(/\r?\n/).length
  assert.equal(count(), 3)
  assert.equal(readdirSync(file('.cache')).filter(n => n.startsWith('uv-download-')).length, 0)
  const first = read('uv.log')
  assert.equal(first.trim().split('\n').length, 6)
  assert.equal(prepare().status, 0)
  assert.equal(read('uv.log'), first)
  assert.equal(count(), 3)
  put(uv, 'corrupt')
  // A stale marker must not hide a missing interpreter, and a tampered cache must not execute.
  const missing = file('.venv/Scripts/python.exe')
  unlinkSync(missing)
  assert.equal(prepare().status, 1)
  assert.equal(read('uv.log'), first)
})
