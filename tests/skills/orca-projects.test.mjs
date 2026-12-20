import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { skillProjects } from '../../backend/src/orca/skill-projects.mjs'

// Keep Orca, user projects, and their settings completely outside these tests.
async function catalog(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'yy-orca-projects-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const repos = []
  const worktrees = []
  const details = new Map()
  const inspected = []
  async function add(id, repoFields = {}, rowFields = {}) {
    const path = join(dir, id)
    await mkdir(path)
    const repo = { id, kind: 'folder', path, displayName: id, ...repoFields }
    repos.push(repo)
    const row = { id: id + '::' + path, repoId: id, path, hostId: 'local', isArchived: false, ...rowFields }
    worktrees.push(row)
    const detail = { worktree: { ...row } }
    details.set('id:' + row.id, detail)
    return { repo, row, detail, path }
  }
  async function call(method, params) {
    if (method === 'repo.list') return { repos }
    if (method === 'worktree.list') return { worktrees }
    assert.equal(method, 'worktree.show')
    inspected.push(params.worktree)
    if (!details.has(params.worktree)) throw Error('unreachable')
    return details.get(params.worktree)
  }
  return { dir, add, repos, worktrees, inspected, details, read: () => skillProjects(call) }
}

test('only verified folder and Git workspaces appear, without metadata from Orca', async t => {
  const c = await catalog(t)
  const folder = await c.add('a', { extra: 'internal' })
  const git = await c.add('b', { kind: 'git' })
  const linked = join(c.dir, 'linked')
  await mkdir(linked)
  const row = { ...git.row, path: linked, id: 'b::' + linked, displayName: 'c', git: { path: linked } }
  c.worktrees.push(row)
  c.details.set('id:' + row.id, { worktree: row })
  assert.deepEqual(await c.read(), [
    { name: 'a', path: folder.path }, { name: 'b', path: git.path }, { name: 'c', path: linked }
  ])
  assert.equal(c.inspected.length, 3)
})

test('remote, hidden, bot, ambiguous and unverifiable rows never trigger a workspace lookup', async t => {
  const c = await catalog(t)
  await c.add('ssh', { connectionId: 'ssh' })
  await c.add('remote', { executionHostId: 'runtime:test' })
  await c.add('hidden', { hiddenAt: 1 })
  await c.add('invisible', {}, { visible: false })
  await c.add('archived', {}, { isArchived: true })
  await c.add('bare', {}, { isBare: true })
  await c.add('pruned', {}, { git: { prunable: true } })
  await c.add('bot', {}, { botOwner: { botId: 'demo' } })
  await c.add('unknown', {}, { hostId: undefined })
  await c.add('owner', {}, { runtimeOwnerEnvironmentId: 'remote' })
  await c.add('unrelated', {}, { id: 'other' })
  const duplicate = await c.add('duplicate')
  c.repos.push({ ...duplicate.repo, connectionId: 'ambiguous' })
  const collision = await c.add('collision')
  c.worktrees.push(collision.row)
  await c.add('swapped', { path: duplicate.path })
  await c.add('missing', { path: join(c.dir, 'missing-dir'), kind: 'git' })
  const alias = join(c.dir, 'alias')
  await symlink(duplicate.path, alias, process.platform === 'win32' ? 'junction' : 'dir')
  await c.add('link', { path: alias, kind: 'git' })
  assert.deepEqual(await c.read(), [])
  assert.deepEqual(c.inspected, [])
})

test('show rechecks ownership, identity and availability per workspace', async t => {
  const c = await catalog(t)
  const keep = await c.add('keep')
  const bot = await c.add('owned')
  bot.detail.botOwned = true
  const moved = await c.add('moved')
  moved.detail.worktree = keep.row
  const remote = await c.add('remote')
  remote.detail.worktree.hostId = 'ssh:remote'
  const missing = await c.add('unavailable')
  c.details.delete('id:' + missing.row.id)
  assert.deepEqual(await c.read(), [{ name: 'keep', path: keep.path }])
  assert.equal(c.inspected.length, 5)
})

test('invalid RPC catalog fails closed and CLI rejects arguments without contacting Orca', async () => {
  await assert.rejects(skillProjects(async () => ({})))
  const script = fileURLToPath(new URL('../../backend/src/orca/skill-projects.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [script, 'forbidden'], { encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 1)
  assert.equal(result.stderr, '')
  assert.deepEqual(JSON.parse(result.stdout), [])
})
