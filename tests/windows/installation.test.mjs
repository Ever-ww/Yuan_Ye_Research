import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempDisposableSync,
  readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const windows = { skip: process.platform !== 'win32' }
const installer = 'orca-windows-setup.exe'

async function fixture(t) {
  const temp = realpathSync(tmpdir())
  const stage = mkdtempDisposableSync(join(temp, 'YY installation 测试-'))
  assert.equal(dirname(realpathSync(stage.path)), temp)
  t.after(() => stage.remove())
  const path = (...parts) => join(stage.path, ...parts)
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'ProgramData', 'ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)']) {
    const original = process.env[key]
    process.env[key] = stage.path
    t.after(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
  }
  const module = path('backend/src/yy/installation.mjs')
  mkdirSync(dirname(module), { recursive: true })
  copyFileSync(new URL('../../backend/src/yy/installation.mjs', import.meta.url), module)
  const { readInstallationManifest: read, observeInstallations: record } = await import(pathToFileURL(module).href)
  return { read, record, path, manifest: path('YY-Research/installation-manifest.json') }
}

test('只检测 TinyTeX、已有 Orca 与缓存的安装包时不将其标记为 YY 所有', windows, async t => {
  const { read, record, path, manifest } = await fixture(t)
  for (const name of ['Programs/Orca/Orca.exe', '.cache/TinyTeX/bin/windows/pdflatex.exe', 'Downloads/' + installer]) {
    mkdirSync(dirname(path(name)), { recursive: true })
    writeFileSync(path(name), 'fixture')
  }
  assert.ok(await record())
  await record({ orcaSource: 'yy' })
  assert.deepEqual(await read(), {
    version: 1, installers: [], orca: { source: 'existing' }, tinytex: { source: 'existing' },
  })
  assert.doesNotMatch(readFileSync(manifest, 'utf8'), /Programs|fixture|Downloads/)
})

test('Write 安装的工具链仅标记为已检测，不纳入清理清单', windows, async t => {
  const { read, record, path } = await fixture(t)
  const tex = path('YY-Research/Tools/TinyTeX/bin/windows/pdflatex.exe')
  mkdirSync(dirname(tex), { recursive: true })
  writeFileSync(tex, 'fixture')
  assert.ok(await record())
  const data = await read()
  assert.equal(data.tinytex.source, 'existing')
  assert.deepEqual(data.installers, [])
})

test('下载收据只接受本次校验的普通文件，拒绝路径、替换和硬链接', windows, async t => {
  const { read, record, path } = await fixture(t)
  mkdirSync(path('Downloads'))
  const file = path('Downloads', installer)
  writeFileSync(file, 'fixture')
  const before = lstatSync(file, { bigint: true })
  const save = fileName => record({ download: { fileName, before } })
  assert.ok(await record({ orcaSource: 'yy' }))
  await record({ orcaInstalled: true })
  assert.equal((await read()).orca.source, 'yy')
  for (const name of ['../' + installer, 'arbitrary.exe', file, 'YY-3-4-' + installer + ':data']) {
    assert.equal(await save(name), false)
  }
  writeFileSync(file, 'replacement')
  assert.equal(await save(installer), false)
  linkSync(file, path('backup'))
  assert.equal(await record({ download: { fileName: installer, before: lstatSync(file, { bigint: true }) } }), false)
  assert.deepEqual((await read()).installers, [])
})

test('下载收据使用 Windows 创建时间，旧收据或同名同内容但创建时间不同的文件不算 YY 下载', windows, async t => {
  const { read, record, path, manifest } = await fixture(t)
  mkdirSync(path('Downloads'))
  const file = path('Downloads', installer)
  writeFileSync(file, 'fixture')
  const before = lstatSync(file, { bigint: true })
  const createdMs = Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '[Math]::Floor(([IO.File]::GetCreationTimeUtc($env:YY_TEST_FILE).Ticks - 621355968000000000L) / 10000L)'],
  { env: { ...process.env, YY_TEST_FILE: file }, windowsHide: true, encoding: 'utf8' }))
  assert.equal(await record({ download: { fileName: installer, before: { ...before, birthtimeNs: before.birthtimeNs - 1_000_000n } } }), false)
  assert.ok(await record({ download: { fileName: installer, before } }))
  const data = await read()
  assert.equal(data.installers[0].createdMs, createdMs)
  data.installers[0].createdMs -= 1
  writeFileSync(manifest, JSON.stringify(data))
  assert.deepEqual((await read()).installers, [])
  delete data.installers[0].createdMs
  writeFileSync(manifest, JSON.stringify(data))
  assert.deepEqual((await read()).installers, [])
  assert.ok(await record({ orcaInstalled: true }))
  assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')).installers, [])
})

test('不覆盖不兼容的安装清单，不沿目录联接写入清单', windows, async t => {
  const { read, record, path, manifest } = await fixture(t)
  mkdirSync(path('other'))
  symlinkSync(path('other'), path('YY-Research'), 'junction')
  assert.equal(await record(), false)
  assert.equal(existsSync(manifest), false)
  process.env.LOCALAPPDATA = path('Local')
  mkdirSync(path('Local/YY-Research'), { recursive: true })
  const file = path('Local/YY-Research/installation-manifest.json')
  for (const value of ['{', '{"version":2}', JSON.stringify({
    version: 1, installers: [{ fileName: '../' + installer, sha256: '0'.repeat(64), size: 1 }],
    orca: { source: 'existing' }, tinytex: { source: 'unknown' },
  })]) {
    writeFileSync(file, value)
    assert.equal(await record({ orcaInstalled: true }), false)
    assert.equal(await read(), undefined)
    assert.equal(readFileSync(file, 'utf8'), value)
  }
})
