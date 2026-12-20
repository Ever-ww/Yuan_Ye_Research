import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { ProviderCatalog } from '../../frontend/src/plugins/read/provider-catalog.ts'

const engine = { id: 'baidu', kind: 'engine', name: '百度翻译', models: [], configured: true, revision: 'v1' }
const bot = { id: 'orca', kind: 'llm', name: '小译', models: [], configured: false, revision: 'bot-1' }

test('引擎预加载共享请求，插件停用后丢弃旧响应，重新启用会重建列表', async () => {
  const requests = []
  const catalog = new ProviderCatalog((path, signal) => {
    const work = Promise.withResolvers()
    requests.push({ path, signal, ...work })
    return work.promise
  })
  const first = new AbortController()
  const loading = catalog.start(first.signal)
  assert.equal(catalog.load(), loading)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].path, '/providers?cached=true')
  first.abort()
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(catalog.snapshot(), undefined)
  const next = catalog.start(new AbortController().signal)
  requests[1].resolve([engine, bot])
  await next
  requests[0].resolve([{ ...engine, revision: 'outdated' }])
  await loading
  const paper = catalog.snapshot()
  paper.splice(0)
  await catalog.load()
  assert.equal(catalog.snapshot()[0].revision, 'v1')
  assert.equal(requests.length, 2)
})

test('慢速 Orca 检测不阻塞清单，不覆盖其间保存的设置，也不把私有表单数据带入缓存', async () => {
  const late = Promise.withResolvers()
  let probes = 0
  const catalog = new ProviderCatalog(async path => {
    if (path === '/providers?cached=true') return [engine, { ...bot, needsProbe: true }]
    probes++
    return late.promise
  })
  const changes = []
  catalog.addEventListener('change', event => changes.push(event.detail.id))
  await catalog.start(new AbortController().signal)
  assert.equal(catalog.snapshot()[0].id, 'baidu')
  catalog.refreshIfStale()
  assert.equal(probes, 1)
  const saved = { ...engine, revision: 'v2', appId: 'private', url: 'local', hasKey: true }
  catalog.changed(saved)
  late.resolve([engine, { ...bot, configured: true, revision: 'bot-2' }])
  await setImmediate()
  assert.deepEqual(changes, ['baidu', 'orca'])
  const items = catalog.snapshot()
  assert.equal(items[0].revision, 'v2')
  assert.equal(items[1].configured, true)
  for (const field of ['url', 'appId', 'hasKey']) assert.ok(!(field in items[0]))
  await catalog.settings(async () => [saved, items[1]])
  catalog.refreshIfStale()
  assert.equal(probes, 1)
  assert.deepEqual(changes, ['baidu', 'orca'])
})

test('启动失败可重试，后台刷新失败时保留原有引擎，后续仍能更新', async () => {
  let calls = 0
  const catalog = new ProviderCatalog(async () => {
    if (++calls % 2) throw new Error('offline')
    return [{ ...engine, revision: 'v' + calls }]
  })
  await assert.rejects(catalog.start(new AbortController().signal), /offline/)
  await catalog.load()
  assert.equal(catalog.snapshot()[0].revision, 'v2')
  catalog.refreshIfStale(true)
  await setImmediate()
  assert.equal(catalog.snapshot()[0].revision, 'v2')
  catalog.refreshIfStale(true)
  await setImmediate()
  assert.equal(catalog.snapshot()[0].revision, 'v4')
})
