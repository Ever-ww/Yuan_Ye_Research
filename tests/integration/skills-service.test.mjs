import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { isolatedHost, python } from '../skills/private-service.mjs'

test('Skills 独立服务经 YY 上传、预览、持久化、删除，拒绝跨域和绕开代理的请求', {
  skip: !existsSync(python) && '请先运行 npm run setup:skills',
  timeout: 45000,
}, async t => {
  const { origin, settings } = await isolatedHost(t)
  const base = origin + '/api/skills/'
  const control = origin + '/api/yy/services/skills'
  const headers = { origin, 'x-yy-action': '1' }
  const synthetic = 'yy-test-value-no-live-credentials'
  async function send(url, body, status = 200, method = 'POST') {
    const init = !body ? {} : body instanceof FormData ? { method, body, headers } : {
      method, body: JSON.stringify(body), headers: { ...headers, 'content-type': 'application/json' },
    }
    const res = await fetch(url, init)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.equal(res.headers.has('x-yy-skills-token'), false)
    const raw = await res.text()
    assert.equal(raw.includes(synthetic), false)
    assert.equal(res.status, status, raw)
    return JSON.parse(raw)
  }
  assert.equal((await send(control)).state, 'idle')
  assert.equal((await fetch(base + 'catalog', { headers: { origin: 'https://example.org' } })).status, 403)
  assert.equal((await fetch(base + 'library/remove', { method: 'POST', headers: { origin }, body: '{}' })).status, 403)
  assert.equal((await send(control)).state, 'idle')
  const worker = await send(control, { action: 'start' })
  assert.equal(worker.state, 'running')
  assert.match(worker.address, /^127\.0\.0\.1:[1-9]\d{0,4}$/)
  assert.deepEqual(Object.keys(worker).sort(), ['address', 'busy', 'live', 'state'])
  const direct = 'http://' + worker.address
  assert.equal((await fetch(direct + '/api/skills/library')).status, 403)
  assert.equal((await fetch(direct + '/_yy/service', { headers: { 'x-yy-control': '1' } })).status, 403)
  assert.equal((await send(base + 'sync')).running, false)
  assert.ok((await send(base + 'catalog')).items.length)
  assert.equal((await send(base + 'settings')).autoSync, false)
  const saved = await send(base + 'settings', { token: synthetic }, 200, 'PATCH')
  assert.equal(saved.hasToken, true)
  assert.equal(Object.hasOwn(saved, 'token'), false)
  assert.deepEqual((await send(base + 'library')).items, [])

  const form = new FormData()
  form.append('file', new Blob(['---\nname: review\ndescription: Demo\n---\n只做预览。']), 'SKILL.md')
  const ticket = await send(base + 'library/upload', form)
  const choice = { token: ticket.token, path: ticket.items[0].path }
  const preview = await send(base + 'library/preview', choice)
  assert.equal(preview.name, 'review')
  assert.deepEqual((await send(base + 'library')).items, [])
  const selection = { ...choice, version: preview.version }
  await send(base + 'library/install', selection)
  const { items, directory } = await send(base + 'library')
  assert.equal(directory, settings.YY_SHARED_SKILLS_DATA)
  assert.equal(items.length, 1)
  assert.equal(items[0].noteEnabled, false)
  assert.equal(existsSync(settings.YY_WRITE_DATA), false)
  assert.equal(existsSync(settings.YY_NOTE_DATA), false)

  assert.equal((await send(control, { action: 'restart' })).state, 'running')
  assert.equal((await send(base + 'settings')).hasToken, true)
  assert.deepEqual((await send(base + 'library')).items, items)
  await send(base + 'library/install', selection, 409)
  await send(base + 'library/remove', { name: preview.name, version: preview.version })
  assert.deepEqual((await send(base + 'library')).items, [])
  assert.equal((await send(control, { action: 'stop' })).state, 'stopped')
  await send(base + 'library', undefined, 503)
  assert.equal((await send(control)).state, 'stopped')
})
