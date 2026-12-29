import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, lstatSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync,
  realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { stageDownload } from './download-fixture.mjs'

const windows = { skip: process.platform !== 'win32', timeout: 30000 }

// Use the real cmd and Windows transfer helper against a local fixture.
// The temporary verification helper checks the fixture, never a real installer.
async function exercise(t, mode) {
  const temp = realpathSync(tmpdir())
  const stage = mkdtempDisposableSync(join(temp, 'YY download 测试-'))
  assert.equal(dirname(realpathSync(stage.path)), temp)
  t.after(() => stage.remove())
  const env = { USERPROFILE: stage.path, LOCALAPPDATA: stage.path, NO_PROXY: '127.0.0.1', PROCESSOR_ARCHITEW6432: 'AMD64' }
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key]
    t.after(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
    process.env[key] = value
  }
  const dir = join(stage.path, 'backend/src/orca')
  const downloads = join(stage.path, 'Downloads')
  mkdirSync(downloads)
  const name = 'orca-windows-setup.exe'
  writeFileSync(join(downloads, name), 'untouched')
  // The 1-byte gate forces an exact intermediate measurement irrespective of
  // network packet boundaries. The rest crosses multiple writer buffers.
  const first = Buffer.of(123)
  const last = Buffer.alloc(256 * 1024, 42)
  const total = first.length + last.length
  const expectedTotal = ['chunked', 'stale-head'].includes(mode) ? null : total
  const requests = []
  const sample = Promise.withResolvers()
  const server = createServer((request, response) => {
    if (request.url === '/' + name) {
      response.writeHead(302, { Location: '/private-redirect', 'Content-Length': 3 })
      return response.end('xyz')
    }
    requests.push([request.headers.range, request.headers['if-range']])
    if (mode === 'head' || mode === 'stale-head') {
      if (request.method === 'HEAD') {
        assert.equal(request.headers['if-match'], '"asset-A"')
        return response.writeHead(200, { 'Content-Length': mode === 'head' ? total : total + 100,
          ETag: mode === 'head' ? '"asset-A"' : '"asset-B"' }).end()
      }
      response.setHeader('ETag', '"asset-A"')
    }
    if (mode === 'known') response.setHeader('Content-Length', total)
    if (mode === 'resume') {
      const offset = requests.length === 1 ? 0 : first.length
      response.writeHead(206, { 'Content-Range': 'bytes ' + offset + '-' + (total - 1) + '/' + total,
        ETag: '"asset-A"', 'Content-Length': total - offset })
      if (offset) return response.end(last)
    }
    if (mode === 'range') {
      response.writeHead(206, { 'Content-Range': 'bytes 0-' + (total - 1) + '/' + total, ETag: '"asset-A"' })
    }
    response.write(first)
    // Exercise a real in-flight measurement, even on a busy CI machine.
    // Unblock after 8s on regressions so the assertion can report the events.
    const timeout = setTimeout(sample.resolve, 8000)
    sample.promise.then(() => {
      clearTimeout(timeout)
      if (mode === 'resume') response.destroy()
      else response.end(last)
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  stageDownload(stage.path, server.address().port)
  const mod = join(dir, 'windows.mjs')
  copyFileSync(new URL('../../backend/src/orca/windows.mjs', import.meta.url), mod)
  mkdirSync(join(dir, '../yy'))
  copyFileSync(new URL('../../backend/src/yy/installation.mjs', import.meta.url), join(dir, '../yy/installation.mjs'))
  writeFileSync(join(dir, 'windows.ps1'), [
    'param($Action, [switch]$Receipt)',
    'if ($Action -ne "verify") { exit 10 }',
    '$files = Get-ChildItem -LiteralPath "$env:USERPROFILE\\Downloads" -Filter "YY-*.exe"',
    'if (!$files -or $files[0].Length -ne ' + total + ') { exit 13 }',
    'if ($Receipt) { $files[0].Name }',
  ].join('\r\n'))
  const { downloadOrca } = await import(pathToFileURL(mod).href)
  const updates = []
  await downloadOrca(progress => {
    updates.push({ ...progress })
    if (progress.received === first.length) sample.resolve()
  })
  assert.deepEqual(updates.at(-1), { phase: 'verifying', received: total, total: expectedTotal })
  assert.ok(updates.every(item => item.total === null || item.total === total))
  assert.doesNotMatch(JSON.stringify(updates), /private-redirect|\.exe|Downloads|asset-A/)
  if (mode === 'head' || mode === 'stale-head') assert.equal(requests.length, 2)
  if (mode === 'resume') {
    assert.deepEqual(requests, [['bytes=0-', undefined], ['bytes=1-', '"asset-A"']])
    assert.ok(updates.some(p => p.phase === 'retrying' && p.received === first.length && p.total === total))
    assert.ok(updates.every((p, i) => !i || p.received >= updates[i-1].received))
  }
  assert.ok(updates.some(p => p.phase === 'downloading' && p.received === first.length &&
    p.total === expectedTotal), JSON.stringify(updates))
  const [file, ...other] = readdirSync(downloads).filter(path => path !== name)
  assert.deepEqual(other, [])
  assert.deepEqual(readFileSync(join(downloads, file)), Buffer.concat([first, last]))
  assert.equal(readFileSync(join(downloads, name), 'utf8'), 'untouched')
  const path = join(stage.path, 'YY-Research/installation-manifest.json')
  const record = JSON.parse(readFileSync(path, 'utf8'))
  assert.deepEqual(record.installers, [
    { fileName: file, size: total, sha256: createHash('sha256').update(first).update(last).digest('hex'),
      createdMs: Number(lstatSync(join(downloads, file), { bigint: true }).birthtimeNs / 1_000_000n) },
  ])
  // Verifying a cached file must never claim a replacement with the same name.
  writeFileSync(join(downloads, file), Buffer.alloc(total))
  await downloadOrca()
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), record)
}

test('Orca 下载按最终响应长度与本次临时文件字节数报告进度', windows, t => exercise(t, 'known'))
test('分块传输只报告已收字节数，不使用跳转响应的长度', windows, t => exercise(t, 'chunked'))
test('代理移除总长度时使用同一安装包的 HEAD 长度', windows, t => exercise(t, 'head'))
test('额外查询的安装包版本已变化时忽略旧长度', windows, t => exercise(t, 'stale-head'))
test('分块传输也可从 206 Content-Range 获取安装包总大小', windows, t => exercise(t, 'range'))
test('断线后回到最新发布地址，携带强 ETag 从已下载字节继续', windows, t => exercise(t, 'resume'))
