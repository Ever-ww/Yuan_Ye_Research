import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { installRuntimeLicenses, verifyRuntimeLicenses } from '../../scripts/runtime-licenses.mjs'

// This small fixture requires the same two environments as the Windows build,
// but it does not freeze executables, launch the application or touch a ZIP.
test('Windows 打包只接受 Python 随附的 VC 文件，并核对嵌套许可和 certifi 源码', {
  skip: process.platform !== 'win32',
}, t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'YY runtime notices-'))
  t.after(() => dir.remove())
  const runtime = join(dir.path, 'app/runtime')
  const licenses = join(runtime, 'licenses')
  const root = resolve(import.meta.dirname, '../..')
  for (const [suffix, env, service] of [['note', '.venv-note', 'yy-note'], ['', '.venv', 'yy-read']]) {
    const python = join(root, env, 'Scripts/python.exe')
    const site = join(root, env, 'Lib/site-packages')
    const internal = join(runtime, service, '_internal')
    mkdirSync(join(internal, 'certifi'), { recursive: true })
    if (!suffix) copyFileSync(join(site, 'certifi/cacert.pem'), join(internal, 'certifi/cacert.pem'))
    const base = execFileSync(python, ['-I', '-B', '-X', 'utf8', '-c', 'import sys; print(sys.base_prefix)'], { encoding: 'utf8' }).trim()
    const vc = 'VCRUNTIME140.dll'
    const system = ['ucrtbase.dll', 'api-ms-win-core-sample.dll']
    for (const name of system) writeFileSync(join(internal, name), 'fixture')
    if (existsSync(join(base, vc))) copyFileSync(join(base, vc), join(internal, vc))
    installRuntimeLicenses(dir.path, python, site, suffix)
    for (const name of system) assert.ok(!existsSync(join(internal, name)))
    if (existsSync(join(base, vc))) assert.deepEqual(readFileSync(join(internal, vc)), readFileSync(join(base, vc)))
  }
  verifyRuntimeLicenses(dir.path)
  const files = readdirSync(licenses, { recursive: true })
  assert.ok(files.every(name => !/direct_url\.json|RECORD|METADATA/.test(name)))
  assert.deepEqual(readFileSync(join(licenses, 'certifi/core.py')), readFileSync(join(root, '.venv/Lib/site-packages/certifi/core.py')))
  for (const [path, pattern] of [
    ['app/runtime/yy-note/_internal/api-ms-win-core-sample.dll', /系统 DLL/],
    ['app/runtime/yy-read/_internal/VCRUNTIME140.dll', /VC 运行库/],
    ['app/runtime/licenses/LIBMPDEC-LICENSE.txt', /运行库许可/],
    ['app/runtime/licenses/certifi/core.py', /certifi/],
    [join('app/runtime/licenses', files.find(name => /more_itertools-.+LICENSE$/i.test(name))), /more_itertools/],
  ]) {
    const file = join(dir.path, path)
    const saved = existsSync(file) && readFileSync(file)
    writeFileSync(file, '')
    assert.throws(() => verifyRuntimeLicenses(dir.path), pattern)
    if (saved) writeFileSync(file, saved)
    else unlinkSync(file)
  }
  verifyRuntimeLicenses(dir.path)
})
