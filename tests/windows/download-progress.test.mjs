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

const windows = { skip: process.platform !== 'win32', timeout: 30000 }

// Use the real cmd, curl and Windows proxy fallback against a local fixture.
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
  mkdirSync(dir, { recursive: true })
  mkdirSync(downloads)
  const name = 'orca-windows-setup.exe'
  writeFileSync(join(downloads, name), 'untouched')
  // Use whole output buffers so PowerShell's 10,000-byte writer and curl can
  // both flush all fixture bytes before the final chunk arrives.
  const first = Buffer.alloc(mode === 'windows' ? 260000 : 256 * 1024, 123)
  const last = Buffer.from('done')
  const total = first.length + last.length
  const sample = Promise.withResolvers()
  const server = createServer((request, response) => {
    if (request.url === '/' + name) {
      response.writeHead(302, { Location: '/private-redirect', 'Content-Length': 3 })
      return response.end('xyz')
    }
    if (mode === 'known') response.setHeader('Content-Length', total)
    response.write(first)
    // Exercise a real in-flight measurement, even on a busy CI machine.
    // Unblock after 8s on regressions so the assertion can report the events.
    const timeout = setTimeout(sample.resolve, 8000)
    sample.promise.then(() => {
      clearTimeout(timeout)
      response.end(last)
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const url = 'https://github.com/stablyai/orca/releases/latest/download/'
  const script = readFileSync(new URL('../../download-orca.cmd', import.meta.url), 'utf8')
  assert.ok(script.includes(url))
  let local = script.replaceAll(url, 'http://127.0.0.1:' + server.address().port + '/')
    .replaceAll('"=https"', '"=http"')
  if (mode === 'windows') local = local.replace('\\curl.exe"', '\\YY-test-no-curl.exe"')
  writeFileSync(join(stage.path, 'download-orca.cmd'), local)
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
  assert.deepEqual(updates.at(-1), { phase: 'verifying', received: total, total: mode === 'known' ? total : null })
  assert.ok(updates.every(item => item.total === null || item.total === total))
  assert.doesNotMatch(JSON.stringify(updates), /private-redirect|\.exe|Downloads/)
  if (mode === 'windows') assert.ok(updates.some(p => p.phase === 'retrying'))
  assert.ok(updates.some(p => p.phase === 'downloading' && p.received === first.length &&
    p.total === (mode === 'known' ? total : null)), JSON.stringify(updates))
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
test('curl 不可用时显示 Windows 网络重试阶段', windows, t => exercise(t, 'windows'))
