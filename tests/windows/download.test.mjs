import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { stageDownload } from './download-fixture.mjs'

test('通过 Windows 下载 ARM64 安装包，已有同名文件保持原样', {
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
  stageDownload(stage.path, server.address().port)
  const downloads = join(stage.path, 'Downloads')
  mkdirSync(downloads)
  const name = 'orca-windows-setup-arm64.exe'
  writeFileSync(join(downloads, name), 'existing file')
  const { stdout } = await promisify(execFile)(join(process.env.SystemRoot, 'System32/cmd.exe'),
    ['/d', '/c', '.\\download-orca.cmd', '--for-workspace'], {
      cwd: stage.path, windowsHide: true, timeout: 20000,
      env: { ...process.env, USERPROFILE: stage.path, PROCESSOR_ARCHITEW6432: 'ARM64' },
    })
  assert.match(stdout, /Downloaded:/)
  assert.equal(readFileSync(join(downloads, name), 'utf8'), 'existing file')
  const [file, ...other] = readdirSync(downloads).filter(value => value !== name)
  assert.deepEqual(other, [])
  assert.ok(file.startsWith('YY-') && file.endsWith('-' + name))
  assert.equal(readFileSync(join(downloads, file), 'utf8'), 'fixture /' + name)
})

// Simulate a connection closing after an actual write, then either serve a
// complete replacement, return an invalid range, or exhaust the retry budget.
for (const mode of ['ignored', 'weak', 'changed', 'offset', '416', 'exhausted']) {
  test('Orca 续传保护 · ' + mode, { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
    const stage = mkdtempDisposableSync(join(realpathSync(tmpdir()), 'YY resume-'))
    t.after(() => stage.remove())
    const requests = []
    const name = 'orca-windows-setup.exe'
    const bytes = Buffer.alloc(192 * 1024, 81)
    const prefix = Buffer.alloc(64 * 1024, 65)
    const server = createServer((request, response) => {
      requests.push([request.headers.range, request.headers['if-range']])
      if (requests.length === 1 || mode === 'exhausted') {
        response.writeHead(200, { 'Content-Length': bytes.length, ETag: mode === 'weak' ? 'W/"A"' : '"A"' })
        response.write(prefix, () => response.socket?.end())
        return
      }
      if (requests.length === 2) {
        if (mode === '416') return response.writeHead(416).end()
        if (mode === 'changed' || mode === 'offset') {
          const start = mode === 'offset' ? prefix.length + 1 : prefix.length
          response.writeHead(206, { ETag: mode === 'changed' ? '"B"' : '"A"',
            'Content-Range': 'bytes ' + start + '-' + (bytes.length - 1) + '/' + bytes.length,
            'Content-Length': bytes.length - start })
          return response.end(bytes.subarray(start))
        }
      }
      response.setHeader('ETag', '"B"')
      response.end(bytes)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    stageDownload(stage.path, server.address().port)
    const dir = join(stage.path, 'Downloads')
    mkdirSync(dir)
    writeFileSync(join(dir, 'unrelated.part'), 'untouched')
    const run = promisify(execFile)(join(process.env.SystemRoot, 'System32/cmd.exe'),
      ['/d', '/c', '.\\download-orca.cmd', '--for-workspace'], {
        cwd: stage.path, windowsHide: true, timeout: 25000,
        env: { ...process.env, USERPROFILE: stage.path, PROCESSOR_ARCHITEW6432: 'AMD64', YY_ORCA_WATCH_DOWNLOAD: '1' },
      })
    if (mode === 'exhausted') {
      await assert.rejects(run, { code: 1 })
      assert.equal(requests.length, 4)
      assert.deepEqual(readdirSync(dir), ['unrelated.part'])
    } else {
      const { stdout } = await run
      assert.match(stdout, /YY_PROGRESS retrying 65536 196608/)
      assert.deepEqual(requests[1], mode === 'weak' ? ['bytes=0-', undefined] : ['bytes=65536-', '"A"'])
      if (['changed', 'offset', '416'].includes(mode)) {
        assert.deepEqual(requests[2], [undefined, undefined])
      } else assert.equal(requests.length, 2)
      assert.deepEqual(readFileSync(join(dir, name)), bytes)
      assert.deepEqual(readdirSync(dir).sort(), [name, 'unrelated.part'])
    }
    assert.equal(readFileSync(join(dir, 'unrelated.part'), 'utf8'), 'untouched')
  })
}
