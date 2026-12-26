import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempDisposableSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { verifyPackageFonts } from '../../scripts/font-audit.mjs'
import { verifyPackageLicenses } from '../../scripts/license-audit.mjs'

// Test a disposable extraction, never the developer's runnable release folder.
test('桌面版 ZIP 含两个入口、完整许可与运行环境，卸载清单覆盖 Electron', { timeout: 120000 }, async t => {
  const project = resolve(import.meta.dirname, '../..')
  const release = resolve(process.env.YY_PACKAGE_DIR || join(project, 'release'))
  const temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), 'yy-remove-test-'))
  t.after(() => temp.remove())
  const system = join(process.env.SystemRoot, 'System32')
  const name = 'YY-Research-Windows-x64.zip'
  const archive = join(release, name)
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(archive)) digest.update(chunk)
  assert.equal(readFileSync(join(release, 'SHA256SUMS.txt'), 'ascii').trim(), digest.digest('hex') + '  ' + name)
  const folder = join(temp.path, 'YY-Research')
  const extract = () => execFileSync(join(system, 'tar.exe'), ['-xf', archive, '-C', temp.path], { windowsHide: true })
  extract()
  verifyPackageFonts(folder)
  verifyPackageLicenses(folder)
  for (const file of [
    'YY-Research.exe', 'YY-Research-Web.exe', 'Uninstall.exe', 'resources.pak', 'locales/zh-CN.pak',
    'icudtl.dat', 'ffmpeg.dll', 'app/runtime/node.exe', 'app/dist/index.html', 'app/scripts/launch-yy.mjs',
    'app/backend/src/yy/workspace-control.cjs',
    'app/runtime/yy-read/yy-read.exe', 'app/runtime/yy-note/yy-note.exe',
  ]) assert.ok(statSync(join(folder, file)).size > 0, file)
  const pkg = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'))
  assert.equal(readFileSync(join(folder, 'version'), 'utf8').trim().replace(/^v/, ''), pkg.devDependencies.electron)
  for (const file of ['LICENSE', 'LICENSES.chromium.html'])
    assert.deepEqual(readFileSync(join(folder, file)), readFileSync(join(project, 'node_modules/electron/dist', file)))
  for (const file of ['resources/default_app.asar', 'resources/app.asar', 'electron.exe'])
    assert.equal(existsSync(join(folder, file)), false, file)
  const app = join(folder, 'resources/app')
  const shell = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'))
  assert.equal(shell.version, pkg.version)
  assert.equal(shell.main, 'main.cjs')
  for (const file of [shell.main, 'navigation.cjs', 'workspace.cjs', 'close-action.cjs'])
    assert.deepEqual(readFileSync(join(app, file)), readFileSync(join(project, 'desktop', file)))
  assert.deepEqual(readFileSync(join(app, 'yy-logo.png')), readFileSync(join(project, 'frontend/src/assets/yy-logo.png')))
  const guide = readFileSync(join(folder, '使用说明.txt'), 'utf8')
  assert.match(guide, /双击 YY-Research\.exe 启动桌面版/)
  assert.match(guide, /记住我的选择.*关闭窗口时/)
  assert.match(guide, /浏览器版，可双击 YY-Research-Web\.exe/)
  for (const exe of ['YY-Research.exe', 'YY-Research-Web.exe']) {
    assert.deepEqual(readFileSync(join(folder, exe)), readFileSync(join(release, 'YY-Research', exe)))
  }

  // Exercise the existing cleanup fixture after moving the portable app.
  const portable = join(temp.path, 'portable')
  renameSync(folder, portable)
  const paper = join(temp.path, 'paper.tex')
  writeFileSync(paper, 'outside')
  execFileSync(join(system, 'WindowsPowerShell/v1.0/powershell.exe'), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File',
    join(import.meta.dirname, 'uninstall-fixture.ps1'), '-Test', 'Application',
  ], { cwd: temp.path, windowsHide: true })
  assert.equal(existsSync(portable), false)
  assert.equal(readFileSync(paper, 'utf8'), 'outside')
  extract()
  assert.ok(existsSync(join(folder, 'YY-Research.exe')))
})
