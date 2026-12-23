import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, renameSync,
  symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { agentLaunchPath, mergeAgentPath } from '../../backend/src/orca/agent-launch.mjs'
import { loadAgentCache, saveAgentCache } from '../../backend/src/orca/agent-cache.mjs'
import { catalog } from '../../backend/src/orca/agent-registry.mjs'
import { inspectAgentCommands } from '../../backend/src/orca/agent-diagnostics.mjs'

const windows = { skip: process.platform !== 'win32', timeout: 15000 }

function setup(t) {
  const tmp = realpathSync(tmpdir())
  const folder = mkdtempDisposableSync(join(tmp, 'YY 路径 '))
  t.after(() => folder.remove())
  const root = folder.path
  const env = {
    USERPROFILE: root, APPDATA: join(root, 'Roaming'), LOCALAPPDATA: root,
    Path: join(root, 'bin'), PATHEXT: '.EXE;.CMD',
  }
  const calls = []
  function put(path, content = 'fixture') {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
    return file
  }
  const launch = (options = {}) => agentLaunchPath({ env, probe: async (file, args) => {
    calls.push({ file, args })
    return true
  }, ...options })
  return { root, env, calls, put, launch }
}

test('Windows PATH 去重，保留原有其他目录和优先级，缺少 Agent 时保持原值', () => {
  const original = 'C:\\Windows;"c:\\bin\\";D:\\Tool;C:\\Windows\\;C:\\End'
  assert.equal(mergeAgentPath(original, []), original)
  assert.equal(mergeAgentPath(original, [
    { file: 'C:\\Bin\\codex.exe' }, { file: 'c:\\bin\\claude.cmd' },
    { file: 'D:\\Tool\\gemini.exe', override: true },
  ]), 'D:\\Tool;C:\\Bin;C:\\Windows;C:\\End')
})

test('含多个 Agent 的目录维持原有查找顺序，避免注册顺序覆盖首选版本', windows, async t => {
  const { env, put, calls, launch } = setup(t)
  const selected = put('bin/claude.exe')
  const other = put('other/codex.exe')
  put('other/claude.exe')
  env.Path += ';' + dirname(other)
  assert.equal(await launch(), env.Path)
  assert.equal(await launch(), env.Path)
  assert.deepEqual(new Set(calls.map(item => item.file)), new Set([selected, other]))
})

test('三种版本检测并行，下一次复用缓存，单个程序原地更新只复查该项', windows, async t => {
  const { root, env, put, calls, launch } = setup(t)
  const codex = put('.local/bin/codex.exe')
  const claude = put('Roaming/npm/claude.cmd')
  const gemini = put('Roaming/npm/gemini.cmd')
  const tested = new Set()
  const gate = Promise.withResolvers()
  const before = { ...env }
  const path = await launch({ probe: async (file, args) => {
    assert.deepEqual(args, ['--version'])
    tested.add(file)
    if (tested.size === 3) gate.resolve()
    await gate.promise
    return true
  } })
  assert.deepEqual(tested, new Set([codex, claude, gemini]))
  assert.equal(path, [dirname(codex), dirname(claude), env.Path].join(';'))
  assert.deepEqual(env, before)
  assert.deepEqual(Object.keys(await loadAgentCache(root)), ['codex', 'claude', 'gemini'])
  assert.equal(await launch(), path)
  assert.deepEqual(calls, [])
  put('Roaming/npm/gemini.cmd', 'upgraded')
  assert.equal(await launch(), path)
  assert.deepEqual(calls, [{ file: gemini, args: ['--version'] }])
})

test('失效的扩展缓存重新发现最新版本，配置路径优先，删除后不保留旧记录', windows, async t => {
  const { env, root, put, calls, launch } = setup(t)
  const make = v => put('.vscode/extensions/openai.chatgpt-' + v + '-win32-' + process.arch +
    '/bin/windows-' + (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '/codex.exe')
  const old = make('1.2.1')
  assert.equal((await launch()).split(';')[0], dirname(old))
  renameSync(old, old + '.old')
  make('1.2.9')
  const latest = make('1.2.10')
  assert.equal((await launch()).split(';')[0], dirname(latest))
  const explicit = put('custom/codex.exe')
  env.YY_AGENT_CODEX_PATH = explicit
  assert.equal((await launch()).split(';')[0], dirname(explicit))
  assert.equal((await launch()).split(';')[0], dirname(explicit))
  renameSync(explicit, explicit + '.old')
  assert.equal(await launch(), env.Path)
  assert.deepEqual(await loadAgentCache(root), {})
  assert.deepEqual(calls.map(item => item.file), [old, latest, explicit])
})

test('Orca 自定义命令优先且不执行附带参数、解释器和管道，缓存不含用户参数', windows, async t => {
  const { env, root, put, calls, launch } = setup(t)
  const { DatabaseSync } = await import('node:sqlite')
  const directory = join(env.APPDATA, 'orca/profiles/local-default')
  mkdirSync(directory, { recursive: true })
  const db = new DatabaseSync(join(directory, 'profile-state.db'))
  const codex = put('指定目录/codex.exe')
  try {
    db.exec('CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY, payload TEXT)')
    db.prepare('INSERT INTO profile_state_documents VALUES (?,?)').run('settings', JSON.stringify({
      agentCmdOverrides: { codex: '"' + codex + '" --token confidential', claude: 'node.exe script',
        gemini: 'gemini | shell' },
    }))
  } finally { db.close() }
  env.YY_AGENT_CODEX_PATH = put('alternate/codex.exe')
  put('bin/codex.exe')
  put('bin/node.exe')
  put('bin/gemini.cmd')
  assert.equal(await launch(), dirname(codex) + ';' + env.Path)
  assert.deepEqual(calls, [{ file: codex, args: ['--version'] }])
  assert.doesNotMatch(readFileSync(join(root, 'YY-Research/AgentCache/paths.json'), 'utf8'), /confidential|token/)
})

test('异常、失败、超时及缺失互相隔离，忽略缓存提供的额外路径、相对目录和联接', windows, async t => {
  const { env, put, root, launch } = setup(t)
  const unknown = put('unknown/codex.exe')
  await saveAgentCache(root, { codex: { file: unknown, stamp: 'bad' } })
  const link = join(root, 'linked')
  symlinkSync(dirname(unknown), link, 'junction')
  env.Path += ';' + link + ';relative;\\\\server\\folder'
  const good = put('.local/bin/claude.exe')
  const broken = put('bin/gemini.exe')
  const tested = new Set()
  const path = await launch({ probe: async file => {
    tested.add(file)
    if (file === broken) throw new Error('probe failure')
    return file === good
  } })
  assert.deepEqual(tested, new Set([good, broken]))
  assert.equal(path, dirname(good) + ';' + env.Path)
  put('bin/codex.cmd')
  const aborted = new Set()
  const keepAlive = delay(1500)
  const partial = await launch({ budgetMs: 500, probe: async (file, args, { signal }) => {
    if (file !== broken) return false
    signal.addEventListener('abort', () => aborted.add(file), { once: true })
    await keepAlive
    return false
  } })
  assert.ok(aborted.has(broken))
  assert.equal(partial, path)
  assert.deepEqual(Object.keys(await loadAgentCache(root)), ['claude'])
})

test('Orca 全量命令只探测 Windows 支持项，限制并发、合并共享目录并能复用缓存', windows, async t => {
  const { put, env, launch, calls } = setup(t)
  const supported = catalog.filter(item => !item.unsupported?.includes('win32'))
  assert.equal(catalog.length, 47)
  assert.equal(new Set(catalog.map(item => item.id)).size, 47)
  assert.equal(supported.length, 46)
  const expected = new Map()
  for (const item of supported) {
    const command = put('.local/bin/' + item.command + '.exe')
    if (!item.launcherOnly) expected.set(command, item.args)
  }
  const dir = dirname(put('.local/bin/orca.exe'))
  expected.set(put('.local/bin/dsh.exe'), ['--version'])
  for (const name of ['cmd', 'orca-dev', 'orca-ide', 'cursor', 'trae']) put('bin/' + name + '.exe')
  const tested = new Map()
  let active = 0, peak = 0
  const path = await launch({ probe: async (file, args) => {
    tested.set(file, args)
    peak = Math.max(peak, ++active)
    await delay(10)
    active--
    return true
  } })
  assert.equal(peak, 3)
  assert.deepEqual(tested, expected)
  assert.deepEqual(tested.get(join(dir, 'hermes.exe')), ['acp', '--version'])
  assert.equal(path, dir + ';' + env.Path)
  assert.equal(await launch(), path)
  assert.deepEqual(calls, [])
})

test('别名、用户停用、带连字符的自定义路径以及 DeepSeek 的双命令条件一致', windows, async t => {
  const { root, put, env, calls, launch } = setup(t)
  const expected = new Set(['cbc', 'qoder', 'kimi-code', 'mistral-vibe'].map(name => put('bin/' + name + '.cmd')))
  const custom = put('中国区/qodercn.cmd')
  const override = put('指定/agy.exe')
  const qwen = put('AppData/Local/qwen-code/bin/qwen.cmd')
  env.YY_AGENT_QODER_CN_PATH = custom
  expected.add(custom).add(override).add(qwen)
  const ui = put('.local/bin/dst.exe')
  put('bin/copilot.exe')
  put('bin/claude.exe')
  put('bin/orca.exe')
  const { DatabaseSync } = await import('node:sqlite')
  const profile = join(env.APPDATA, 'orca/profiles/local-default')
  mkdirSync(profile, { recursive: true })
  const db = new DatabaseSync(join(profile, 'profile-state.db'))
  try {
    db.exec('CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY, payload TEXT)')
    db.prepare('INSERT INTO profile_state_documents VALUES (?,?)').run('settings', JSON.stringify({
      disabledTuiAgents: ['claude', 'copilot'],
      agentCmdOverrides: { antigravity: '& "' + override + '" --extra', 'mistral-vibe': 'mistral-vibe' },
    }))
  } finally { db.close() }
  const { agents } = await inspectAgentCommands({ env })
  assert.equal(agents.length, 47)
  assert.equal(agents.find(a => a.id === 'claude-agent-teams').reason, 'unsupported-runtime')
  assert.equal(agents.find(a => a.id === 'copilot').reason, 'disabled')
  assert.equal(agents.find(a => a.id === 'dsh').reason, 'missing-dependency')
  assert.equal(agents.filter(a => a.status === 'found').length, expected.size)
  assert.ok(!JSON.stringify(agents).includes(root.split('\\').at(-1)))
  assert.ok(!(await launch()).split(';').includes(dirname(ui)))
  assert.deepEqual(new Set(calls.map(c => c.file)), expected)
  calls.length = 0
  const dependency = put('Roaming/npm/dsh.cmd')
  const path = (await launch()).split(';')
  assert.ok(path.includes(dirname(ui)) && path.includes(dirname(dependency)))
  assert.deepEqual(calls, [{ file: dependency, args: ['--version'] }])
  renameSync(dependency, dependency + '.old')
  assert.ok(!(await launch()).split(';').includes(dirname(ui)))
})

test('注册其他 Agent 只需提供发现规则和版本参数，未命中不写负缓存', windows, async t => {
  const { calls, put, launch, env } = setup(t)
  const registry = [{ id: 'extra', name: 'Extra', command: 'tool', args: ['-v'], locations: ['tools'] }]
  assert.equal(await launch({ registry }), env.Path)
  const extra = put('tools/tool.exe')
  assert.equal(await launch({ registry }), dirname(extra) + ';' + env.Path)
  assert.deepEqual(calls, [{ file: extra, args: ['-v'] }])
})
