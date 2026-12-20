import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync,
  unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

test('Windows 源码启动检测保留旧时间戳的插件增删与清单改动', { skip: process.platform !== 'win32' }, t => {
  const temp = realpathSync(tmpdir())
  const fixture = mkdtempDisposableSync(join(temp, 'yy-plugin-cache-'))
  assert.equal(dirname(realpathSync(fixture.path)), temp)
  t.after(() => fixture.remove())
  const file = name => join(fixture.path, name)
  for (const dir of ['scripts', 'frontend/src/plugins/sample', 'dist', 'node_modules/vite',
    'node_modules/typescript', 'node_modules/sirv']) mkdirSync(file(dir), { recursive: true })
  copyFileSync(new URL('../../scripts/start-yy.ps1', import.meta.url), file('scripts/start-yy.ps1'))
  // Run the actual source launcher with an offline build counter and no server or browser.
  writeFileSync(file('scripts/launch-yy.mjs'), '')
  writeFileSync(file('package.json'), JSON.stringify({ private: true, scripts: { build: 'node build.mjs' } }))
  writeFileSync(file('build.mjs'), `import { appendFileSync } from 'node:fs'
    appendFileSync('dist/index.html', 'X')`)
  for (const name of ['frontend/index.html', 'frontend/tsconfig.json', 'vite.config.mjs',
    'node_modules/vite/package.json', 'node_modules/typescript/package.json', 'node_modules/sirv/package.json',
    'package-lock.json', 'node_modules/.package-lock.json']) writeFileSync(file(name), '{}')
  const dir = file('frontend/src/plugins/sample')
  const manifest = join(dir, 'manifest.ts')
  function launch() {
    utimesSync(dir, 1, 1)
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', file('scripts/start-yy.ps1')], {
      cwd: fixture.path, windowsHide: true, timeout: 25000,
      env: { ...process.env, YY_NO_OPEN: '1', npm_config_offline: 'true' },
    })
    return readFileSync(file('dist/index.html'), 'utf8').length
  }

  assert.equal(launch(), 1)
  assert.equal(launch(), 1)
  writeFileSync(manifest, 'export default { status: "planned" }')
  utimesSync(manifest, 1, 1)
  assert.equal(launch(), 2)
  writeFileSync(manifest, 'export default { status: "available" }')
  utimesSync(manifest, 1, 1)
  assert.equal(launch(), 3)
  unlinkSync(manifest)
  assert.equal(launch(), 4)
  assert.equal(launch(), 4)
})
