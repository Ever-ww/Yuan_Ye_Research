import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

test('第三方卸载只启动双签名匹配的 Orca 交互向导，保留项目 TinyTeX 并回退至用户指引', {
  skip: process.platform !== 'win32', timeout: 30000,
}, t => {
  const temp = realpathSync(tmpdir())
  const stage = mkdtempDisposableSync(join(temp, 'YY third party-'))
  assert.equal(dirname(realpathSync(stage.path)), temp)
  t.after(() => stage.remove())
  const root = join(stage.path, 'Programs/Orca')
  mkdirSync(join(root, 'resources'), { recursive: true })
  for (const file of ['Orca.exe', 'Uninstall Orca.exe', 'resources/app.asar']) {
    writeFileSync(join(root, file), 'not an executable')
  }
  const tex = join(stage.path, '.cache/TinyTeX')
  mkdirSync(tex, { recursive: true })
  writeFileSync(join(tex, '.tinytex'), 'fixture')
  const source = readFileSync(new URL('../../scripts/uninstall-third-party.ps1', import.meta.url), 'utf8')
  // Remove the native launcher even before loading the mock. No real uninstaller,
  // settings URI or browser window may open during the fixture.
  const helper = source.replaceAll('Start-Process', 'Open-Fixture')
  assert.doesNotMatch(helper, /Start-Process|Invoke-Expression|Remove-Item|::Start\(/i)
  writeFileSync(join(stage.path, 'isolated.ps1'), helper)
  const fixture = join(stage.path, 'fixture.ps1')
  copyFileSync(new URL('./uninstall-third-party-fixture.ps1', import.meta.url), fixture)
  const result = JSON.parse(execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fixture,
  ], { windowsHide: true, encoding: 'utf8' }))
  assert.deepEqual(result.ok, { status: 0, targets: [join(root, 'Uninstall Orca.exe')] })
  for (const mode of ['registered','mismatch','unsigned-app','unsigned-wizard','other-product','link','wrong-publisher']) {
    assert.deepEqual(result[mode], { status: 10, targets: ['ms-settings:appsfeatures'] }, mode)
  }
  assert.deepEqual(result.portable, { status: 10, targets: ['https://yihui.org/tinytex/#:~:text=To%20uninstall%20TinyTeX'] })
  assert.deepEqual(result.blocked, { status: 1, targets: [] })
  assert.equal(readFileSync(join(tex, '.tinytex'), 'utf8'), 'fixture')
})
