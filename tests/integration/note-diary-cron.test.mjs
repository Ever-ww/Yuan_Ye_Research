import assert from 'node:assert/strict'
import test from 'node:test'
import { createDiaryCron } from '../../backend/src/note/diary-cron.mjs'

const prompt = '小记专用测试技能，路径与指令不会出现在前端。'
const owner = { selector: { kind: 'self' } }
const enabled = { enabled: true, time: '22:05' }
const local = { id: 'local-id', hostId: 'local', name: '小记', agent: 'codex' }

function fixture() {
  const host = {
    bots: [local], automations: [], runs: [], calls: [],
    // One-shot transport fault, either side of an actual mutation.
    fail: '', lose: '', onShow: null, barrier: null,
  }
  const getTransport = () => ({ call: async (method, args) => {
    host.calls.push({ method, args })
    if (host.fail === method) throw Error('internal transport failure')
    const { automations, runs } = host
    let result
    switch (method) {
      case 'bots.list': return { botsEnabled: true, bots: host.bots }
      case 'automation.list': return { automations: structuredClone(automations) }
      case 'automation.show':
        host.onShow?.(automations[0])
        return { automation: structuredClone(automations[0]), owner }
      case 'automation.create':
        automations.push({ ...args, id: 'native-id', executionTargetType: 'local',
          createdAt: 12345, updatedAt: 12345, nextRunAt: Date.now() + 600000 })
        result = { automation: structuredClone(automations[0]) }
        break
      case 'automation.update':
        Object.assign(automations[0], args.updates)
        result = { automation: structuredClone(automations[0]) }
        break
      case 'automation.runs':
        return { runs: structuredClone(runs) }
      case 'automation.runNow': {
        if (host.barrier) await host.barrier.promise
        const run = {
          id: 'run-' + runs.length, automationId: args.id, status: 'pending', trigger: 'manual',
          outputSnapshot: { content: '仅存在于本机运行记录' },
        }
        runs.unshift(run)
        automations[0].lastRunAt = Date.now()
        result = { run: structuredClone(run) }
        break
      }
      default: throw Error('unexpected method')
    }
    if (host.lose === method) throw Error('receipt lost')
    return result
  } })
  return Object.assign(host, {
    cron: createDiaryCron({ getTransport, prompt }),
    callsTo(method) { return this.calls.filter(row => row.method === method).map(row => row.args) },
  })
}

test('小记每日计划只读初始化，禁用不创建，启用用本地时区且只改原任务', async () => {
  const f = fixture()
  const initial = await f.cron.status()
  assert.equal(initial.state, 'ready')
  assert.equal(initial.time, '22:00')
  assert.equal(initial.scheduled, false)
  assert.equal(initial.enabled, false)
  assert.deepEqual(f.callsTo('automation.list'), [owner])
  assert.equal((await f.cron.configure({ enabled: false, time: '00:00' })).time, '00:00')
  assert.equal(f.automations.length, 0)
  assert.equal((await f.cron.runNow()).triggered, undefined)
  assert.equal((await f.cron.configure(enabled)).scheduled, true)
  const [created] = f.callsTo('automation.create')
  assert.equal(created.rrule, 'FREQ=DAILY;BYHOUR=22;BYMINUTE=5')
  assert.equal(created.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone)
  assert.equal(created.timezoneExplicit, true)
  assert.equal(created.prompt, prompt)
  assert.equal(created.agentId, 'codex')
  assert.deepEqual(created.bot, { botId: local.id, runsIn: 'new', resultsTo: 'none' })
  assert.deepEqual(created.destination, owner)
  assert.equal((await f.cron.configure(enabled)).enabled, true)
  assert.equal(f.callsTo('automation.update').length, 0)
  for (const time of ['00:00', '09:01', '23:59']) {
    const result = await f.cron.configure({ enabled: true, time })
    assert.equal(result.time, time)
    assert.equal(result.enabled, true)
  }
  assert.equal((await f.cron.configure({ enabled: false, time: '23:59' })).enabled, false)
  const updates = f.callsTo('automation.update')
  assert.deepEqual(updates[0].expectedOwner, owner)
  assert.equal(updates[0].updates.rrule, 'FREQ=DAILY;BYHOUR=0;BYMINUTE=0')
  assert.deepEqual(updates.at(-1).updates, { enabled: false })
  assert.ok(updates.every(p => p.id === 'native-id' && !p.updates.prompt && !p.updates.bot))
  assert.equal(f.callsTo('automation.create').length, 1)
  assert.equal(f.callsTo('automation.runNow').length, 0)
})

test('小记计划拒绝异常时间、重复或非本机 Bot，保留冲突和手工更改', async () => {
  const f = fixture()
  for (const time of ['22:00:00', '24:00', '-1:09', '12:60', '7:59', '12:34\n', '', null]) {
    assert.notEqual((await f.cron.configure({ enabled: true, time })).state, 'ready')
  }
  assert.equal(f.calls.length, 0)
  for (const [bots, state] of [[[], 'missing'], [[{ ...local, hostId: 'ssh' }], 'missing'],
    [[{ ...local, paused: true }], 'unavailable'], [[local, local], 'conflict']]) {
    f.bots = bots
    assert.equal((await f.cron.configure(enabled)).state, state)
  }
  assert.equal(f.automations.length, 0)
  f.bots = [local]
  await f.cron.configure(enabled)
  const [task] = f.automations
  const target = task.bot
  for (const patch of [{ name: '改过' }, { prompt: '另一个任务' }, { creationKey: '' },
    { precheck: { command: 'custom' } }, { once: {} }, { executionTargetType: 'ssh' },
    { bot: { ...target, botId: 'other' } }, { bot: { ...target, resultsTo: 'chat' } },
    { bot: { ...target, runsIn: 'chat' } }, { rrule: 'FREQ=HOURLY' }]) {
    f.automations = [{ ...task, ...patch }]
    assert.equal((await f.cron.configure({ ...enabled, enabled: false })).state, 'conflict')
    assert.equal((await f.cron.runNow()).state, 'conflict')
  }
  f.automations = [task, { ...task, id: 'other' }]
  assert.equal((await f.cron.status()).state, 'conflict')
  f.automations = [task]
  f.onShow = row => { row.updatedAt++ }
  assert.equal((await f.cron.configure({ ...enabled, enabled: false })).state, 'conflict')
  assert.equal(f.callsTo('automation.update').length + f.callsTo('automation.runNow').length, 0)
})

test('原生计划丢回执后只复核，补记不抢正在执行或即将调度的时段', async () => {
  const f = fixture()
  f.lose = 'automation.create'
  assert.equal((await f.cron.configure(enabled)).state, 'ready')
  f.lose = 'automation.update'
  assert.equal((await f.cron.configure({ ...enabled, time: '12:03' })).time, '12:03')
  f.lose = 'automation.runNow'
  f.automations[0].nextRunAt = Date.now() + 5000
  assert.equal((await f.cron.runNow()).triggered, undefined)
  f.automations[0].nextRunAt = Date.now() + 120000
  f.barrier = Promise.withResolvers()
  const first = f.cron.runNow()
  assert.equal(f.cron.busy(), true)
  assert.equal((await f.cron.runNow()).state, 'unavailable')
  f.barrier.resolve()
  const result = await first
  assert.equal(result.triggered, true)
  assert.equal(result.running, true)
  assert.equal(f.cron.busy(), false)
  assert.doesNotMatch(JSON.stringify(result), /本机运行记录|小记专用测试技能/)
  for (const status of ['pending', 'dispatching', 'dispatched']) {
    f.runs[0].status = status
    assert.equal((await f.cron.runNow()).running, true)
  }
  f.runs[0].status = 'completed'
  assert.equal((await f.cron.status()).running, false)
  for (const m of ['automation.create', 'automation.update', 'automation.runNow']) assert.equal(f.callsTo(m).length, 1)
  assert.ok(f.callsTo('automation.runs').every(row => row.preview && row.automationId === 'native-id'))
  assert.deepEqual(f.callsTo('automation.runNow')[0], { id: 'native-id', expectedOwner: owner })
})

test('补记结果未决时保留证据，不发送第二次，后续历史可消除未决', async () => {
  const f = fixture()
  await f.cron.configure(enabled)
  f.fail = 'automation.runNow'
  assert.equal((await f.cron.runNow()).state, 'unknown')
  f.fail = ''
  assert.equal((await f.cron.runNow()).state, 'unknown')
  assert.equal(f.callsTo('automation.runNow').length, 1)
  f.runs.push({ id: 'delayed', automationId: 'native-id', status: 'dispatched', trigger: 'manual' })
  const status = await f.cron.status()
  assert.equal(status.state, 'ready')
  assert.equal(status.running, true)
  assert.equal((await f.cron.runNow()).triggered, undefined)
  assert.equal(f.callsTo('automation.runNow').length, 1)
})
