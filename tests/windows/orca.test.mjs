import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

test('Windows Orca 识别安装位置和架构，启动前校验程序及安装包', { skip: process.platform !== 'win32' }, () => {
  const output = execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', fileURLToPath(new URL('./orca-fixture.ps1', import.meta.url)),
  ], { windowsHide: true, encoding: 'utf8' })
  const cases = JSON.parse(output)
  assert.deepEqual(cases.absent, { installed: false, running: false, downloaded: false, supported: true })
  assert.equal(cases.denied, 15)
  assert.equal(cases.standard.installed, true)
  assert.equal(cases.standard.running, false)
  assert.equal(cases.custom.installed, true)
  assert.equal(cases.active.running, true)
  assert.deepEqual(cases.afterClose, { installed: true, running: false, downloaded: false, supported: true })
  assert.equal(cases.unsupported.supported, false)
  assert.equal(cases.validX64.downloaded, true)
  assert.equal(cases.wrongArch.downloaded, false)
  assert.equal(cases.invalid.downloaded, false)
  assert.equal(cases.altArm64.downloaded, true)
  assert.equal(cases.verifiedDownload, 'YY-10-20-orca-windows-setup-arm64.exe')
  assert.equal(cases.missingAfterWizard, 'unknown')
  assert.equal(cases.newInstallation, 'yy')
  assert.equal(cases.existingInstallation, 'existing')
  assert.deepEqual(cases.infoAbsent, { installed: false, version: null })
  assert.equal(cases.desktopAbsent, 11)
  for (const action of ['info', 'desktop']) {
    assert.equal(cases[action + 'Denied'], 15)
    assert.equal(cases[action + 'Untrusted'], 12)
    assert.equal(cases[action + 'Unsupported'], 10)
  }
  for (const key of ['missingCompanion', 'untrustedCompanion', 'malformedVersion']) {
    assert.deepEqual(cases[key], { installed: true, version: null })
  }
  assert.deepEqual(cases.exactVersion, { installed: true, version: '1.4.305' })
  assert.deepEqual(cases.previewVersion, { installed: true, version: '1.4.306-rc.2' })
  assert.equal(cases.desktopFromServe, 0)
  assert.deepEqual(cases.launches, [
    'C:\\YYFixture\\Custom Folder\\Orca.exe',
    'C:\\YYFixture\\Custom Folder\\Orca.exe',
    'C:\\YYFixture\\Custom Folder\\Orca.exe',
    'C:\\YYFixture\\Downloads\\YY-10-20-orca-windows-setup-arm64.exe',
    'C:\\YYFixture\\Downloads\\YY-10-20-orca-windows-setup-arm64.exe',
  ])
  assert.equal(cases.failedStart, 12)
  assert.equal(cases.failedInstall, 13)
  assert.equal(cases.cancelledInstall, 14)
  assert.equal(cases.completedInstall, 0)
  assert.deepEqual(cases.nodeLaunches, [false, false, false, false, false], 'Orca 和安装向导应以桌面模式启动')
  assert.equal(cases.callerMode, '1', '启动不应改变调用方的 Electron 环境')
  const serve = {
    args: '--serve --serve-bind 127.0.0.1 --serve-port 6768 --serve-no-pairing --serve-refuse-public',
    style: 'Hidden',
  }
  const interactive = { args: '', style: '' }
  assert.deepEqual(cases.startOptions, [serve, serve, interactive, interactive, interactive],
    '后台运行仅绑定本机，打开桌面端和安装向导时不传后台参数')
  assert.equal(cases.started, '7213-638921997000000000')
  assert.equal(cases.inspected, 0)
  for (const kind of ['reusedPid', 'visible', 'otherCommand', 'otherOwner', 'otherAddress', 'untrusted',
    'releaseOtherOwner']) {
    assert.equal(cases[kind], 16, kind)
  }
  assert.equal(cases.releaseVisible, 0, '退出 YY 时保留正在使用的桌面窗口')
  assert.equal(cases.beforeStop, 0)
  assert.equal(cases.stopped, 0)
  assert.equal(cases.afterStop, 1)
  assert.equal(cases.delayedRelease, 0)
  assert.equal(cases.afterRelease, 2)
})

test('查询版本和打开桌面端隔离 PowerShell 模块并保留 YY 后台记录', {
  skip: process.platform !== 'win32',
}, async t => {
  const stage = mkdtempDisposableSync(join(tmpdir(), 'YY Orca desktop-'))
  t.after(() => stage.remove())
  const dir = join(stage.path, 'backend/src/orca')
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(stage.path, '.cache'))
  const record = join(stage.path, '.cache/orca-serve.instance')
  const original = '7213-638921997000000000'
  writeFileSync(record, original)
  copyFileSync(new URL('../../backend/src/orca/windows.mjs', import.meta.url), join(dir, 'windows.mjs'))
  // No real app, registry, or signing call is used by this helper.
  writeFileSync(join(dir, 'windows.ps1'), [
    'param($Action)',
    'if ($env:PSModulePath -like "*YYIncompatibleModules*") { exit 12 }',
    'if ($Action -eq "info") { Write-Output \'{"installed":true,"version":"1.4.305"}\'; exit 0 }',
    'if ($Action -eq "desktop") { exit 0 }',
    'exit 11',
  ].join('\r\n'))
  const { getOrcaDesktopInfo, openOrcaDesktop } = await import(pathToFileURL(join(dir, 'windows.mjs')))
  const before = process.env.PSModulePath
  process.env.PSModulePath = join(stage.path, 'YYIncompatibleModules')
  t.after(() => {
    if (before === undefined) delete process.env.PSModulePath
    else process.env.PSModulePath = before
  })
  assert.deepEqual(await getOrcaDesktopInfo(), { installed: true, version: '1.4.305' })
  await openOrcaDesktop()
  assert.equal(readFileSync(record, 'utf8'), original)
  assert.equal(process.env.PSModulePath, join(stage.path, 'YYIncompatibleModules'))
})
