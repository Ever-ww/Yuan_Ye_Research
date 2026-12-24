import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const windows = { skip: process.platform !== 'win32', timeout: 45000 }
test('本机配对只接受同会话、固定回环地址的 Orca 后台和已签名配套 CLI', windows, () => {
  const { serve, desktop, invalidDesktop, invalidCompanion, ...wrongListener } = JSON.parse(execFileSync(
    'powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      fileURLToPath(new URL('./orca-pair-fixture.ps1', import.meta.url))],
    { windowsHide: true, encoding: 'utf8' },
  ))
  assert.deepEqual(serve, {
    launcher: 'C:\\YY Test\\Programs\\Orca\\resources\\bin\\orca.exe', instance: '8102-638921997000000000',
  })
  assert.equal(desktop, 18)
  assert.equal(wrongListener.unpinned, 18)
  assert.equal(wrongListener.wildcard, 18)
  assert.equal(invalidDesktop, 12)
  assert.equal(invalidCompanion, 12)
  for (const [key, code] of Object.entries(wrongListener)) assert.equal(code, 18, key)
})

test('本机配对限定调用参数，校验前后实例，拒绝异常结果且错误不含命令输出', { ...windows, timeout: 85000 }, async t => {
  const temp = realpathSync(tmpdir())
  const fixture = mkdtempDisposableSync(join(temp, 'YY pair fixture-'))
  assert.equal(dirname(realpathSync(fixture.path)), temp)
  t.after(() => fixture.remove())
  const dir = join(fixture.path, 'backend/src/orca')
  mkdirSync(dir, { recursive: true })
  const module = join(dir, 'windows.mjs')
  copyFileSync(new URL('../../backend/src/orca/windows.mjs', import.meta.url), module)
  // A copy of the adapter launches Node running the fixture's "pair" script. No Orca or real link.
  writeFileSync(join(dir, 'windows.ps1'), [
    'param($Action)',
    'if ($Action -ne "pair-target") { exit 18 }',
    'if ((Get-Content mode) -eq "slow") { Start-Sleep -Milliseconds 10140 }',
    '$ticks = "638921997000000000"',
    'if ((Get-Content mode) -eq "changed" -and (Test-Path issued)) { $ticks = "638921998000000000" }',
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    "[pscustomobject]@{instance=('8102-' + $ticks);launcher='" + process.execPath.replaceAll("'", "''") + "'} | ConvertTo-Json -Compress",
  ].join('\r\n'))
  writeFileSync(join(fixture.path, 'pair'), [
    "const fs = require('node:fs')",
    "const mode = fs.readFileSync('mode','utf8')",
    "fs.appendFileSync('calls', JSON.stringify(process.argv.slice(2)) + '\\n')",
    "const pairingUrl = 'orca://pair?code=fixture'",
    "const offer = {available:true,scope:'runtime',endpoint:'ws://127.0.0.1:6768',pairingUrl}",
    "if (mode === 'changed') fs.writeFileSync('issued', 'yes')",
    "if (mode === 'error') {console.error(pairingUrl); console.log(pairingUrl); process.exit(1)}",
    "if (mode === 'invalid') {console.log(pairingUrl); process.exit(0)}",
    "if (mode === 'remote') offer.endpoint = 'ws://192.0.2.1:6768'",
    "if (mode === 'mobile') offer.scope = 'mobile'",
    "if (mode === 'unavailable') offer.available = false",
    "if (mode === 'extra') offer.pairingUrl += '&extra=123'",
    "if (mode === 'padded') offer.pairingUrl += '='",
    "console.log(JSON.stringify({ok:true,result:offer}))",
  ].join('\n'))
  const { pairOrca } = await import(pathToFileURL(module))
  writeFileSync(join(fixture.path, 'mode'), 'ok')
  // A tab closed while PowerShell verified the target. There must be no CLI call.
  await assert.rejects(pairOrca(() => false), { code: 'pair-failed' })
  await assert.rejects(pairOrca(() => true, 'invalid'), { code: 'not-managed' })
  await assert.rejects(pairOrca(() => true, '8102-638921997000000001'), { code: 'not-managed' })
  const modes = ['ok', 'slow', 'error', 'invalid', 'mobile', 'remote', 'unavailable', 'extra', 'padded', 'changed']
  for (const mode of modes) {
    writeFileSync(join(fixture.path, 'mode'), mode)
    if (mode === 'ok' || mode === 'slow') {
      const expected = mode === 'ok' ? '8102-638921997000000000' : undefined
      assert.equal(await pairOrca(() => true, expected), 'orca://pair?code=fixture')
    } else {
      await assert.rejects(pairOrca(), error => {
        assert.equal(error.code, mode === 'changed' ? 'unverified-listener' : 'pair-failed')
        assert.equal(error.stderr, undefined)
        assert.equal(error.stdout, undefined)
        assert.doesNotMatch(error.message + JSON.stringify(error), /fixture|orca:\/\//)
        return true
      })
    }
  }
  const calls = readFileSync(join(fixture.path, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(calls, modes.map(() => ['--environment', 'local', '--address', '127.0.0.1', '--json']))
})
