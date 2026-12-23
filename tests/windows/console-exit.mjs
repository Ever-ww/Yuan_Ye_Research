import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { randomUUID } from 'node:crypto'

// Run separately on Windows with a private hidden console. Never use the user's Orca.
for (const action of ['CtrlC', 'Close']) {
  test('YY 启动窗口退出 ' + action + ' 释放临时端口并通知后台退出一次', {
    skip: process.platform !== 'win32', timeout: 60000,
  }, async t => {
    const temp = realpathSync(tmpdir())
    const stage = mkdtempDisposableSync(join(temp, 'YY console-'))
    assert.equal(dirname(realpathSync(stage.path)), temp)
    t.after(() => stage.remove())
    const root = resolve(import.meta.dirname, '../..')
    const file = name => join(stage.path, name)
    const noteSource = join(root, 'backend', 'src', 'note')
    for (const entry of ['scripts/launch-yy.mjs', 'backend/src', 'node_modules/sirv',
      'node_modules/@polka/url', 'node_modules/mrmime', 'node_modules/totalist']) {
      cpSync(join(root, entry), file(entry), {
        recursive: true,
        filter: source => dirname(source) !== noteSource || source === join(noteSource, 'service.mjs'),
      })
    }
    const nonce = randomUUID()
    mkdirSync(file('dist'))
    writeFileSync(file('dist/index.html'), nonce)
    const id = process.pid + '-638921997000000000'
    writeFileSync(file('backend/src/orca/status.mjs'), "export const probeOrca = async () => false")
    writeFileSync(file('backend/src/orca/agent-launch.mjs'), "export const agentLaunchPath = async () => ''")
    writeFileSync(file('backend/src/orca/windows.ps1'), [
      'param($Action, $Instance)',
      'if ($Action -eq "detect") { Write-Output \'{"installed":true,"supported":true,"running":false}\'; exit 0 }',
      'if ($Action -eq "start") { Write-Output "' + id + '"; exit 0 }',
      'if ($Action -eq "release") { Add-Content -LiteralPath "release.log" -Encoding ascii -Value $Instance; exit 0 }',
      'exit 16',
    ].join('\r\n'))
    const listener = createServer().listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const port = listener.address().port
    listener.close()
    await once(listener, 'close')
    execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      join(import.meta.dirname, 'console-fixture.ps1'), action, process.execPath, nonce,
    ], {
      cwd: stage.path, windowsHide: true, stdio: 'inherit', timeout: 50000,
      env: { ...process.env, LOCALAPPDATA: stage.path, YY_PORT: String(port), YY_NO_OPEN: '1' },
    })
    assert.deepEqual(readFileSync(file('release.log'), 'ascii').trim().split(/\r?\n/), [id])
    await assert.rejects(fetch('http://127.0.0.1:' + port + '/api/yy/health'))
  })
}
