import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createDiaryCron, uninstallDiary } from '../../backend/src/note/diary-cron.mjs'
import { diaryPrompt } from '../../backend/src/note/diary-prompt.mjs'

const prompt = '小记专用测试技能，路径与指令不会出现在前端。'
const owner = { selector: { kind: 'self' } }
const enabled = { enabled: true, time: '22:05' }
const local = { id: 'local-id', hostId: 'local', name: '小记', agent: 'codex' }

function fixture(text = prompt) {
  const host = {
    bots: [local], automations: [], runs: [], calls: [], owner,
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
        return { automation: structuredClone(automations[0]), owner: host.owner }
      case 'automation.create':
        automations.push({ ...args, id: 'native-id', executionTargetType: 'local',
          createdAt: 12345, updatedAt: 12345, nextRunAt: Date.now() + 600000 })
        result = { automation: structuredClone(automations[0]) }
        break
      case 'automation.update':
        Object.assign(automations[0], args.updates)
        result = { automation: structuredClone(automations[0]) }
        break
      case 'automation.delete':
        host.automations = automations.filter(row => row.id !== args.id)
        result = { removed: true, id: args.id }
        break
      case 'automation.runs':
        if (host.pages) return host.pages[args.cursor ?? 'first']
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
    cron: createDiaryCron({ getTransport, prompt: text }), getTransport,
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

async function removalFixture(t) {
  const base = await realpath(tmpdir())
  const data = await mkdtemp(join(base, 'yy-cron-removal-'))
  t.after(async () => {
    assert.equal(dirname(await realpath(data)), base)
    await rm(data, { recursive: true, force: true })
  })
  const config = join(data, '.yy-automations.json')
  const options = { schema: 'automations/1', papers: true, enabled: true, diaryBot: local.id, time: '22:05' }
  await writeFile(config, JSON.stringify(options))
  const f = fixture(diaryPrompt(data))
  await f.cron.configure(enabled)
  f.calls.length = 0
  const bindings = []
  const binding = async ({ bot }, action) => {
    bindings.push([bot.id, action])
    return { state: 'disconnected' }
  }
  const run = (remove, extra = {}) => uninstallDiary({ data, remove, binding, getTransport: f.getTransport, ...extra })
  return { f, run, config, data, options, bindings }
}

test('卸载日记前只读核对，确认后仅删除本机当前安装的计划和日记技能入口，丢失回执时复核一次', async t => {
  const { f, run, bindings, config, options } = await removalFixture(t)
  const other = { name: '个人提醒', id: 'private-id' }
  f.automations.push(other)
  assert.equal(await run(), 'ready')
  assert.deepEqual(f.calls.map(row => row.method), ['bots.list', 'automation.list', 'automation.runs', 'automation.show'])
  assert.deepEqual(bindings, [])
  assert.equal(await readFile(config, 'utf8'), JSON.stringify(options))
  f.lose = 'automation.delete'
  assert.equal(await run(true), 'removed')
  assert.deepEqual(f.automations, [other])
  assert.deepEqual(bindings, [[local.id, 'remove']])
  const updated = JSON.parse(await readFile(config, 'utf8'))
  assert.equal(updated.enabled, false)
  assert.equal(updated.diaryBot, undefined)
  assert.equal(updated.papers, true)
  assert.equal(await run(true), 'absent')
  assert.deepEqual(f.callsTo('automation.delete'), [{ id: 'native-id', expectedOwner: owner }])
})

test('卸载保留同名异主、其他安装、已改动、将调度、运行中和无法确认的计划', async t => {
  const { f, run, bindings, config, options } = await removalFixture(t)
  const [task] = f.automations
  for (const patch of [{ creationKey: 'someone-else' }, { prompt: diaryPrompt(tmpdir()) }, { createdBy: 'user' },
    { rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=30' }, { enabled: false }, { updatedAt: undefined }]) {
    f.automations = [{ ...task, ...patch }]
    assert.equal(await run(true), 'conflict')
  }
  f.automations = [task]
  f.bots = [{ ...local, id: 'other' }]
  assert.equal(await run(true), 'conflict')
  f.bots = [local]
  f.owner = undefined
  assert.equal(await run(true), 'conflict')
  f.owner = { selector: { kind: 'ssh' } }
  assert.equal(await run(true), 'conflict')
  f.owner = owner
  f.onShow = row => { row.updatedAt++ }
  assert.equal(await run(true), 'conflict')
  f.onShow = undefined
  f.pages = { first: { runs: [], nextCursor: 'more' }, more: { runs: [{ automationId: task.id, status: 'dispatched' }] } }
  assert.equal(await run(true), 'busy')
  f.pages.more = { runs: [], nextCursor: 'more' }
  assert.equal(await run(true), 'unavailable')
  f.pages = undefined
  task.nextRunAt = Date.now() + 5000
  assert.equal(await run(true), 'busy')
  task.nextRunAt += 600000
  f.fail = 'automation.show'
  assert.equal(await run(true), 'unavailable')
  assert.deepEqual(f.callsTo('automation.delete'), [])
  f.fail = 'automation.delete'
  assert.equal(await run(true), 'unknown')
  assert.equal(f.callsTo('automation.delete').length, 1)
  assert.deepEqual(bindings, [])
  assert.equal(await readFile(config, 'utf8'), JSON.stringify(options))
})

test('用户修改过的日记技能无法移除时给出部分完成状态并关闭本地日记', async t => {
  const { f, run, config } = await removalFixture(t)
  assert.equal(await run(true, { binding: async () => ({ state: 'conflict' }) }), 'partial')
  assert.equal(f.automations.length, 0)
  assert.equal(JSON.parse(await readFile(config, 'utf8')).enabled, false)
})

test('卸载脚本只接受明确的操作参数，离线只返回状态码并保留记录', async t => {
  const { data, config, options } = await removalFixture(t)
  const script = fileURLToPath(new URL('../../scripts/uninstall-cron.mjs', import.meta.url))
  function cli(...args) {
    return spawnSync(process.execPath, [script, ...args], { windowsHide: true, encoding: 'utf8',
      env: { ...process.env, YY_NOTE_DATA: data, YY_NOTE_ORCA_DISABLED: '1', YY_LOG_DIR: join(data, 'logs') } })
  }
  assert.equal(cli('--remove', 'user-task-id').status, 2)
  for (const mode of ['--check', '--remove']) {
    const result = cli(mode)
    assert.equal(result.status, 11)
    assert.equal(result.stdout.trim(), 'unavailable')
    assert.equal(result.stderr, '')
  }
  assert.equal(await readFile(config, 'utf8'), JSON.stringify(options))
  await writeFile(config, JSON.stringify({ schema: 'automations/1', enabled: false }))
  assert.equal(cli('--check').status, 0)
  assert.equal(cli('--remove').stdout.trim(), 'absent')
})
