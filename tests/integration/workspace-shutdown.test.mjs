import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createWorkspaceMiddleware } from '../../backend/src/workspace.mjs'

test('工作台先等待 Read 完成撤销，再关闭其依赖的 Orca', async () => {
  const calls = []
  const release = Promise.withResolvers()
  const workspace = createWorkspaceMiddleware({ services: [
    { async shutdown() { await release.promise; calls.push('Read') } },
    { shutdown() { calls.push('Orca') } },
  ] })
  const closing = workspace.shutdown()
  await Promise.resolve()
  assert.deepEqual(calls, [])
  release.resolve()
  await closing
  assert.deepEqual(calls, ['Read', 'Orca'])
})

test('宿主退出会等待各后台清理，单项失败不影响其他服务，重复退出只执行一次', async () => {
  const calls = []
  const workspace = createWorkspaceMiddleware({ services: [
    { shutdown() { calls.push('first'); throw new Error('private context') } },
    { async shutdown() { await delay(10); calls.push('second') } },
  ] })
  const first = workspace.shutdown()
  assert.equal(workspace.shutdown(), first)
  await assert.rejects(first, { message: '部分后台服务未能确认已退出，请检查运行状态。' })
  assert.deepEqual(calls, ['first', 'second'])
})

test('关闭页面连接不会触发退出，开始退出后不再接受新操作', async () => {
  let stopped = 0
  const plugin = (req, res, next) => next()
  plugin.shutdown = () => { stopped++ }
  const workspace = createWorkspaceMiddleware({ services: [plugin] })
  const statuses = []
  const response = { writeHead(code) { statuses.push(code); return this }, end() {} }
  const request = { headers: { host: '127.0.0.1:5173' }, url: '/api/yy/health' }
  workspace(request, response)
  workspace(request, response)
  assert.equal(stopped, 0)
  await workspace.shutdown()
  workspace({ ...request, url: '/api/orca/start' }, response)
  assert.deepEqual(statuses, [200, 200, 503])
  assert.equal(stopped, 1)
})
