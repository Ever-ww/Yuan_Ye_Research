import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { launchPythonWorker } from '../../backend/src/python-proxy.mjs'
import { noteMcp } from '../../backend/src/note/agent-mcp.mjs'

const root = join(import.meta.dirname, '../..')
const python = join(root, '.venv-note', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
const bot = { id: 'test-local', name: '小记', hostId: 'local' }

function orca() {
  const state = { bots: [bot], calls: [], inherited: [] }
  state.call = async (method, params) => {
    state.calls.push(method)
    if (method === 'bots.list') return { botsEnabled: true, bots: state.bots }
    assert.equal(params.botId, bot.id)
    switch (method) {
      case 'bots.tools.list': return {
        own: state.server ? [{ name: state.server.name, remote: false }] : [],
        inherited: state.inherited,
      }
      case 'bots.tools.details': return { server: state.server }
      case 'bots.tools.add':
        assert.equal(params.config.name, 'yy-note')
        state.server = params.config
        throw Error('reply lost after applying')
      case 'bots.tools.remove':
        assert.equal(params.name, 'yy-note')
        state.server = undefined
        return { removed: params.name }
      default: throw Error(method)
    }
  }
  state.manage = (action, port = 6772) => noteMcp({ getTransport: async () => state, python, getPort: () => port }, action)
  return state
}

test('小记 MCP 只操作唯一的本地 Bot，保留同名配置和继承的工具', async () => {
  const t = orca()
  assert.equal((await t.manage()).state, 'disconnected')
  t.server = { name: 'yy-note', command: 'unrelated', args: [], env: [] }
  for (const op of ['connect', 'disconnect']) assert.equal((await t.manage(op)).state, 'conflict')
  t.server = undefined
  t.inherited = [{ name: 'yy-note' }]
  assert.equal((await t.manage('connect')).state, 'conflict')
  for (const bots of [[], [bot, bot], [{ ...bot, hostId: 'remote' }], [{ ...bot, paused: true }]]) {
    t.bots = bots
    assert.equal((await t.manage('connect')).state, 'unavailable')
  }
  assert.ok(t.calls.every(s => ['bots.list', 'bots.tools.list', 'bots.tools.details'].includes(s)))
})

function stdio({ command, args }, tools) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { cwd: tmpdir(), windowsHide: true, timeout: 15000,
      env: { ...process.env, NOTEDISCOVERY_URL: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1' } },
    (error, output) => error ? reject(error) : resolve(output))
    child.stdin.on('error', reject)
    child.stdin.end([
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { method: 'notifications/initialized' }, { id: 2, method: 'tools/list' },
      ...tools.map(([name, args], i) => ({ id: i + 3, method: 'tools/call', params: { name, arguments: args } })),
    ].map(row => JSON.stringify({ jsonrpc: '2.0', ...row })).join('\n') + '\n')
  }).then(output => output.trim().split(/\r?\n/).map(line => JSON.parse(line).result))
}

test('小记独立 stdio MCP 使用实际 Note 端口，读取、检索、反链和图谱可用，不开放写入', {
  skip: !existsSync(python) && '请运行 npm run setup:note', timeout: 45000,
}, async t => {
  const data = await mkdtemp(join(tmpdir(), 'yy-note-mcp-'))
  await mkdir(join(data, '论文'))
  const path = '论文/检索.md'
  const original = '---\ntags: [sampling]\n---\n\n分层抽样方法 #sampling'
  await writeFile(join(data, path), original)
  await writeFile(join(data, '来源.md'), '[[论文/检索]]')
  const worker = launchPythonWorker('note', 'Note failed', { executable: python, data,
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, YY_NOTE_PORT: '0' } })
  t.after(async () => {
    await worker.stop()
    await rm(data, { recursive: true, force: true })
  })
  const { port } = await worker.ready
  const bot = orca()
  assert.deepEqual(await bot.manage('connect', port), { state: 'connected' })
  assert.deepEqual(await bot.manage('connect', port), { state: 'connected' })
  assert.equal(bot.calls.filter(s => s === 'bots.tools.add').length, 1)
  assert.deepEqual(bot.server.env, [])
  assert.equal(bot.server.args.at(-1), String(port))
  const [init, list, read, search, refs, graph, recent, hidden, write, remove, tags, tagged, notes, folders, health] = await stdio(bot.server, [
    ['get_note', { path }], ['search_notes', { query: '分层抽样', folder: '论文' }],
    ['get_backlinks', { path }], ['get_graph', {}], ['get_recent_notes', {}],
    ['get_note', { path: '.hidden/secret.md' }], ['create_note', { path, content: '改写' }], ['delete_note', { path }],
    ['list_tags', {}], ['get_notes_by_tag', { tag: 'sampling' }], ['list_notes', { folder: '论文' }],
    ['list_folders', {}], ['health_check', {}],
  ])
  assert.equal(init.serverInfo.name, 'notediscovery-mcp')
  assert.ok(list.tools.every(item => item.annotations.readOnlyHint))
  assert.ok(!list.tools.some(t => /delete|edit|append|move|create|get_config/.test(t.name)))
  assert.match(read.content[0].text, /分层抽样方法/)
  assert.match(search.content[0].text, /检索/)
  assert.match(refs.content[0].text, /来源/)
  assert.match(graph.content[0].text, /Knowledge Graph/)
  assert.match(recent.content[0].text, /检索/)
  assert.equal(list.tools.length, 10)
  assert.match(tags.content[0].text, /sampling/)
  assert.match(tagged.content[0].text, /检索/)
  assert.match(notes.content[0].text, /检索/)
  assert.match(folders.content[0].text, /论文/)
  assert.equal(health.content[0].text, 'NoteDiscovery OK')
  for (const denied of [hidden, write, remove]) assert.equal(denied.isError, true)
  assert.equal(await readFile(join(data, path), 'utf8'), original)
  assert.deepEqual(await bot.manage('disconnect', port), { state: 'disconnected' })
  assert.equal(bot.calls.filter(s => s === 'bots.tools.remove').length, 1)
})
