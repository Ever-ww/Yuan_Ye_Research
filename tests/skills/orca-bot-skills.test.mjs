import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { botSkillStatus } from '../../backend/src/orca/skill-projects.mjs'

const bot = (name, id = name) => ({ name, id, hostId: 'local' })
const own = (skills = [], agentOnly = []) => ({ own: { skills, agentOnly } })
const enabled = name => ({ name, loadedBy: ['claude', 'agents'] })
const state = state => ({ state, skills: [], agentOnly: [], conflicts: [], unknown: [] })

test('only the five local YY identities are scanned, without writes or project access', async () => {
  const calls = []
  const local = ['小译', '小释', '小记', '小编', '小技'].map(name => bot(name, 'private-' + name))
  const seen = await botSkillStatus(async (method, input) => {
    calls.push([method, input])
    if (method === 'bots.list') return { botsEnabled: true, bots: [
      ...local, { ...bot('小记', 'other'), hostId: 'remote' }, bot('unrelated'),
    ] }
    if (input.botId === 'private-小记') return own([
      { ...enabled('NoteDiscovery-markdown'), folder: 'private-folder', description: 'private-description' },
      { name: 'yy-agent-diary', loadedBy: ['agents'] },
    ], [{ name: 'writing', loadedBy: ['claude'] }])
    return own()
  })
  assert.deepEqual(calls, [['bots.list', undefined],
    ...local.map(row => ['bots.skillProjects.scan', { botId: row.id, repoIds: [] }])])
  const ready = state('ready')
  assert.deepEqual(seen, { translate: ready, explain: ready, write: ready, finder: ready,
    note: { ...ready, skills: ['NoteDiscovery-markdown'], agentOnly: [
      { name: 'yy-agent-diary', loadedBy: ['agents'] }, { name: 'writing', loadedBy: ['claude'] },
    ] } })
  assert.doesNotMatch(JSON.stringify(seen), /private-/)
})

test('unloaded, disabled, conflicting and unknown skills never appear as enabled', async () => {
  const result = await botSkillStatus(async method => method === 'bots.list'
    ? { botsEnabled: true, bots: [bot('小释')] }
    : own([
      enabled('active'), enabled('Ambiguous'), { name: 'shadowed', loadedBy: [] },
      { ...enabled('off'), enabled: false }, { ...enabled('disabled'), disabled: true },
      { name: 'legacy' }, { name: 'new', loadedBy: ['unsupported'] },
    ], [{ name: 'ambiguous', loadedBy: ['claude'] }]))
  assert.deepEqual(result.explain, { state: 'ready', skills: ['active'], agentOnly: [],
    conflicts: ['Ambiguous', 'shadowed', 'off', 'disabled'], unknown: ['legacy', 'new'] })
})

test('missing or paused Bots and ambiguous names are distinct from failed or empty scans', async () => {
  const scans = []
  const result = await botSkillStatus(async (method, input) => {
    if (method === 'bots.list') return { botsEnabled: true, bots: [
      bot('小译', 'a'), bot('小译', 'b'), { ...bot('小记'), paused: true },
      { ...bot('小编'), hostId: 'ssh:x' }, bot('小技'), bot('小释'),
    ] }
    scans.push(input.botId)
    if (input.botId === '小技') throw Error('private RPC response')
    return own()
  })
  assert.deepEqual(scans, ['小释', '小技'])
  assert.deepEqual(result, {
    translate: state('conflict'), explain: state('ready'), note: state('paused'),
    write: state('missing'), finder: state('unavailable'),
  })
  const paused = await botSkillStatus(async method => {
    assert.equal(method, 'bots.list')
    return { botsEnabled: false, bots: [bot('小记')] }
  })
  assert.deepEqual(paused.note, state('paused'))
})

test('invalid catalog, reused IDs and malformed rows fail closed without exposing paths', async () => {
  await assert.rejects(botSkillStatus(async () => ({ bots: [] })))
  const scans = []
  const results = await botSkillStatus(async (method, input) => {
    if (method === 'bots.list') return { botsEnabled: true, bots: [
      bot('小记', 'duplicate'), bot('小译', 'duplicate'), bot('小技'), bot('小编'), bot('小释', ' '),
    ] }
    scans.push(input.botId)
    return input.botId === '小编' ? own([enabled('C:/unsafe')]) : { own: { skills: [] } }
  })
  assert.deepEqual(scans, ['小编', '小技'])
  for (const item of Object.values(results)) assert.deepEqual(item, state('unavailable'))
})

test('bot skill CLI does not accept user-supplied selectors', () => {
  const script = fileURLToPath(new URL('../../backend/src/orca/skill-projects.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [script, '--bot-skills', 'other'], { encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 1)
  assert.equal(result.stderr, '')
  assert.deepEqual(JSON.parse(result.stdout), [])
})
