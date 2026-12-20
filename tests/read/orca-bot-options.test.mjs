import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { creationOptions } from '../../backend/src/orca/orca-bot-options.cjs'

function installation(t) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'yy-options-'))
  t.after(() => temp.remove())
  const module = (path, source) => {
    const file = join(temp.path, 'shared', path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, source)
  }
  module('agent-launch/permissions/agent-chat-permission-support.js', `
    exports.agentChatPermissionModes = id => id === 'codex'
      ? { modes: ['ask', 'auto', 'full-access', 'ask', 'own', 'unknown'] } : null
  `)
  module('agent-session/options/agent-session-option-catalog.js', `
    exports.getAgentSessionOptionLaunchCatalog = id => id === 'codex' ? {
      models: ['one', 'two', 'retired'].map(id => ({
        id, options: [{id: 'effort', kind: { type: 'select', choices: [{value: 'high', label: 'High'}] }}],
      })),
    } : null
  `)
  return join(temp.path, 'cli')
}

test('小释创建选项只读取已发布目录，排除安装提示和不可用智能体，保留自定义模型与聊天专属强度', async t => {
  const calls = []
  const options = await creationOptions(async (method, params) => {
    calls.push([method, params])
    if (method === 'bots.agentChoices') return {
      defaultAgent: 'codex',
      agents: ['copilot', 'codex', 'codex', 'installer', 'disabled', 'old'],
      newChatAgents: [{ agent: 'codex' }, { agent: 'copilot' }, { agent: 'disabled' },
        { agent: 'old', unavailable: 'too-old' }, { agent: 'other' }],
      unavailable: { disabled: 'off' },
    }
    if (params.agent === 'copilot') return { origin: 'unknown' }
    return { origin: 'probe', models: [
      { id: 'provider/model-v2', label: 'Model v2', description: 'not required',
        efforts: [{ value: 'low', label: 'Low', description: 'omit' }],
        chatEfforts: [{ value: 'low' }, { value: 'max' }] },
      { id: 'one', effortsKnown: false, efforts: [] },
      { id: 'two', efforts: [] },
      { id: 'one' }, { id: ' bad' }, { id: 'bad\nid' }, { id: 'm'.repeat(513) }, null,
    ] }
  }, installation(t))
  assert.deepEqual(calls, [
    ['bots.agentChoices', {}],
    ['agentSession.modelCatalog', { agent: 'copilot', savedOnly: true }],
    ['agentSession.modelCatalog', { agent: 'codex', savedOnly: true }],
  ])
  assert.deepEqual(options, {
    defaultAgent: 'codex',
    agents: [
      { id: 'copilot', permissions: [], models: [] },
      { id: 'codex', permissions: ['ask', 'auto', 'full-access'], models: [
        { id: 'provider/model-v2', label: 'Model v2', efforts: [{ id: 'low', label: 'Low' }, { id: 'max', label: 'max' }] },
        { id: 'one', label: 'one', efforts: [{ id: 'high', label: 'High' }] },
        { id: 'two', label: 'two', efforts: [] },
      ] },
    ],
  })
})

test('旧版未提供缓存目录时使用本机 Orca 启动选项，不重试会启动提供方的请求', async t => {
  const calls = []
  const options = await creationOptions(async (method, params) => {
    calls.push([method, params])
    if (method === 'bots.agentChoices') return { defaultAgent: 'absent', newChatAgents: [{ agent: 'codex' }] }
    throw Error('unknown parameter')
  }, installation(t))
  assert.equal(options.defaultAgent, 'codex')
  assert.deepEqual(options.agents[0].models.map(m => m.id), ['one', 'two', 'retired'])
  assert.deepEqual(options.agents[0].models[0].efforts, [{ id: 'high', label: 'High' }])
  assert.deepEqual(calls, [
    ['bots.agentChoices', {}],
    ['agentSession.modelCatalog', { agent: 'codex', savedOnly: true }],
  ])
})

test('没有运行目录时保留默认设置，不推断权限，也不把不可用智能体设为默认', async () => {
  const host = { agents: ['a'], newChatAgents: [{ agent: 'a' }], defaultAgent: 'a' }
  const call = async method => method === 'bots.agentChoices' ? host : { origin: 'unknown' }
  assert.deepEqual(await creationOptions(call), {
    defaultAgent: 'a', agents: [{ id: 'a', permissions: [], models: [] }],
  })
  host.newChatAgents = []
  assert.deepEqual(await creationOptions(call), { defaultAgent: '', agents: [] })
  await assert.rejects(creationOptions(async () => ({})), /Missing Orca agent choices/)
})
