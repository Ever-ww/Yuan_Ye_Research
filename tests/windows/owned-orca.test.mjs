import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync,
  writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const onlyWindows = { skip: process.platform !== 'win32', timeout: 45000 }
const id = process.pid + '-638921997000000000'
const older = process.pid + '-638921996000000000'

function fixture(t) {
  const temp = realpathSync(tmpdir())
  const stage = mkdtempDisposableSync(join(temp, 'YY owned-'))
  assert.equal(dirname(realpathSync(stage.path)), temp)
  t.after(() => stage.remove())
  const dir = join(stage.path, 'backend/src/orca')
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(stage.path, '.cache'))
  const record = join(stage.path, '.cache/orca-serve.instance')
  writeFileSync(record, older)
  const mod = join(dir, 'windows.mjs')
  copyFileSync(new URL('../../backend/src/orca/windows.mjs', import.meta.url), mod)
  // The helper only logs requests in the isolated directory. It never touches real processes.
  writeFileSync(join(dir, 'windows.ps1'), [
    'param($Action, $Instance, [switch]$AllowIdlePort)',
    '$suffix = if ($AllowIdlePort) { "idle" } else { "" }',
    'Add-Content -LiteralPath (Join-Path $PSScriptRoot "requests") -Value "$Action $Instance $suffix" -Encoding ascii',
    'if ($Action -eq "pair-target") { exit 18 }',
    'if ($Action -eq "desktop-target") {',
    '  if (Test-Path (Join-Path $PSScriptRoot "unknown")) { exit 18 }',
    '  Write-Output "' + id + '"',
    '}',
    'if ($Action -eq "desktop-close") {',
    '  [Console]::Out.WriteLine("' + id + '")',
    '  [Console]::Out.Flush()',
    '  if ([Console]::In.ReadLine() -cne $Instance) { exit 16 }',
    '  if (Test-Path (Join-Path $PSScriptRoot "refused")) { exit 19 }',
    '  if (Test-Path (Join-Path $PSScriptRoot "uncertain")) { exit 0 }',
    '  [Console]::Out.WriteLine("closed")',
    '}',
    'if ($Action -eq "start") {',
    '  if (Test-Path (Join-Path $PSScriptRoot "skip")) { exit 0 }',
    '  if (Test-Path (Join-Path $PSScriptRoot "slow")) { Start-Sleep -Milliseconds 800 }',
    '  Write-Output "' + id + '"',
    '}',
    'if ($Action -eq "stop" -and (Test-Path (Join-Path $PSScriptRoot "fail"))) { exit 17 }',
  ].join('\r\n'))
  const log = join(dir, 'requests')
  return {
    dir, record, url: pathToFileURL(mod).href,
    calls: () => existsSync(log) ? readFileSync(log, 'ascii').trim().split(/\r?\n/).map(s => s.trim()) : [],
  }
}

test('普通桌面不签发配对、不关闭窗口，激活后台时绑定已确认的实例', onlyWindows, async t => {
  const { dir, url, calls } = fixture(t)
  const { pairOrca, openOrcaDesktop, startOrca, stopOwnedOrca, identifyOrca } = await import(url)
  await assert.rejects(pairOrca(), error => {
    assert.equal(error.code, 'desktop-running')
    assert.equal(error.instanceId, id)
    assert.equal(error.desktopInstance, undefined)
    return true
  })
  await assert.rejects(openOrcaDesktop('invalid'), { code: 'not-managed' })
  assert.deepEqual(calls(), ['pair-target', 'desktop-target'])
  writeFileSync(join(dir, 'unknown'), '')
  await assert.rejects(pairOrca(), { code: 'unverified-listener' })
  assert.equal(await startOrca(), id)
  assert.equal(await identifyOrca(), id)
  await openOrcaDesktop(id)
  await stopOwnedOrca(id)
  assert.deepEqual(calls(), ['pair-target', 'desktop-target', 'pair-target', 'desktop-target',
    'start', 'inspect ' + id, 'desktop ' + id, 'release ' + id])
})

test('端口空闲选项只传入显式请求的桌面核对和窗口关闭操作', onlyWindows, async t => {
  const { url, calls } = fixture(t)
  const { inspectOrcaDesktop, closeOrcaDesktop } = await import(url)
  assert.equal(await inspectOrcaDesktop({ allowIdlePort: true }), id)
  await closeOrcaDesktop(id, () => true, { allowIdlePort: true })
  assert.equal(await inspectOrcaDesktop(), id)
  assert.deepEqual(calls(), ['desktop-target  idle', 'desktop-close ' + id + ' idle', 'desktop-target'])
})

test('窗口退出复核期间浏览器离开、进程替换或未确认成功，均不得接着启动或配对', onlyWindows, async t => {
  const { dir, url, calls } = fixture(t)
  const { closeOrcaDesktop, pairOrca } = await import(url)
  await assert.rejects(closeOrcaDesktop('invalid'), { code: 'not-managed' })
  await assert.rejects(closeOrcaDesktop(id, () => false), { code: 'not-managed' })
  assert.deepEqual(calls(), [])
  let checks = 0
  await assert.rejects(closeOrcaDesktop(id, () => ++checks === 1), { code: 'not-managed' })
  assert.equal(checks, 2)
  await assert.rejects(closeOrcaDesktop(older), { code: 'not-managed' })
  await closeOrcaDesktop(id)
  writeFileSync(join(dir, 'uncertain'), '')
  await assert.rejects(closeOrcaDesktop(id), { code: 'desktop-close-failed' })
  writeFileSync(join(dir, 'refused'), '')
  await assert.rejects(closeOrcaDesktop(id), { code: 'desktop-close-failed' })
  await assert.rejects(pairOrca(() => true, id), { code: 'unverified-listener' })
  assert.deepEqual(calls(), [...[id, older, id, id, id].map(value => 'desktop-close ' + value), 'pair-target'])
})

test('退出时只停止本次启动的后台，既有记录、未实际启动和重复关闭禁止误停', onlyWindows, async t => {
  const { dir, url, calls } = fixture(t)
  const { startOrca, stopOwnedOrca } = await import(url)
  await assert.rejects(stopOwnedOrca(older), { code: 'not-managed' })
  assert.equal(await startOrca(), id)
  await assert.rejects(stopOwnedOrca(older), { code: 'not-managed' })
  await Promise.all([stopOwnedOrca(id), stopOwnedOrca(id)])
  assert.deepEqual(calls(), ['start', 'release ' + id])
  writeFileSync(join(dir, 'skip'), '')
  assert.equal(await startOrca(), undefined)
  await assert.rejects(stopOwnedOrca(id), { code: 'not-managed' })
  assert.deepEqual(calls(), ['start', 'release ' + id, 'start'])
})

test('手动停止失败后退出不重复终止后台', onlyWindows, async t => {
  const { dir, url, calls } = fixture(t)
  const { startOrca, stopOrca, stopOwnedOrca } = await import(url)
  assert.equal(await startOrca(), id)
  writeFileSync(join(dir, 'fail'), '')
  await assert.rejects(stopOrca(id), { code: 'stop-failed' })
  await assert.rejects(stopOwnedOrca(id), { code: 'not-managed' })
  assert.deepEqual(calls(), ['start', 'stop ' + id])
})

test('独立守护在启动途中或运行时失去父进程均执行复核，拒绝已替换的启动记录', onlyWindows, async t => {
  for (const mode of ['launching', 'abrupt', 'replace']) {
    const { dir, url, record, calls } = fixture(t)
    const done = join(dir, 'guard-exited')
    // Observe the copied helper exiting before reading the final request count.
    appendFileSync(join(dir, 'windows.mjs'), `
      if (process.argv[2] === '--serve-owner') process.on('exit', () => writeFileSync(${JSON.stringify(done)}, 'ok'))`)
    if (mode === 'launching') writeFileSync(join(dir, 'slow'), '')
    const launch = join(dir, 'owner.mjs')
    writeFileSync(launch, `import { startOrca } from ${JSON.stringify(url)}
      import { writeFileSync, existsSync } from 'node:fs'
      import { setTimeout as delay } from 'node:timers/promises'
      let started = false
      const launching = startOrca().then(id => { started = true; return id })
      if (process.argv[2] === 'launching') {
        while (!existsSync(${JSON.stringify(join(dir, 'requests'))})) await delay(10)
        process.exit(started ? 1 : 0)
      }
      const id = await launching
      if (!id) throw new Error('No id')
      if (process.argv[2] === 'replace') writeFileSync(${JSON.stringify(record)}, ${JSON.stringify(older)})
      else process.exit(0)`)
    await run(process.execPath, [launch, mode], { windowsHide: true, timeout: 15000 })
    const until = Date.now() + 10000
    while (Date.now() < until && !existsSync(done)) await delay(100)
    assert.ok(existsSync(done), mode)
    assert.deepEqual(calls(), mode === 'replace' ? ['start'] : ['start', 'release ' + id])
  }
})
