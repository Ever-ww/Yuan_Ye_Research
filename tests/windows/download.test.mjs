import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

test('curl 不可用时通过 Windows 下载，已有同名文件保持原样', {
  skip: process.platform !== 'win32', timeout: 30000,
}, async t => {
  const temp = realpathSync(tmpdir())
  const stage = mkdtempDisposableSync(join(temp, 'YY Downloads-'))
  assert.equal(dirname(realpathSync(stage.path)), temp)
  t.after(() => stage.remove())
  const server = createServer((request, response) => response.end('fixture ' + request.url))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())

  // Use an isolated Downloads directory and a loopback-only response, never an actual installer.
  const source = readFileSync(new URL('../../download-orca.cmd', import.meta.url), 'utf8')
  const base = 'https://github.com/stablyai/orca/releases/latest/download/'
  assert.ok(source.includes(base))
  const mock = source.replace(base, 'http://127.0.0.1:' + server.address().port + '/')
    .replace('\\curl.exe"', '\\YY-test-no-curl.exe"')
  writeFileSync(join(stage.path, 'download-orca.cmd'), mock)
  const downloads = join(stage.path, 'Downloads')
  mkdirSync(downloads)
  const name = 'orca-windows-setup-arm64.exe'
  writeFileSync(join(downloads, name), 'existing file')
  const { stdout } = await promisify(execFile)(join(process.env.SystemRoot, 'System32/cmd.exe'),
    ['/d', '/c', '.\\download-orca.cmd', '--for-workspace'], {
      cwd: stage.path, windowsHide: true, timeout: 20000,
      env: { ...process.env, USERPROFILE: stage.path, PROCESSOR_ARCHITEW6432: 'ARM64' },
    })
  assert.match(stdout, /Retrying with Windows/)
  assert.equal(readFileSync(join(downloads, name), 'utf8'), 'existing file')
  const [file, ...other] = readdirSync(downloads).filter(value => value !== name)
  assert.deepEqual(other, [])
  assert.ok(file.startsWith('YY-') && file.endsWith('-' + name))
  assert.equal(readFileSync(join(downloads, file), 'utf8'), 'fixture /' + name)
})
