import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync,
  realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { loadAgentCache, saveAgentCache } from '../../backend/src/orca/agent-cache.mjs'

const windows = { skip: process.platform !== 'win32' }
const sample = { 'custom-cli': { file: 'C:\\工具 目录\\custom.exe', stamp: '1' } }
function temporary(t) {
  const root = realpathSync(tmpdir())
  const stage = mkdtempDisposableSync(join(root, 'yy-agent-cache-'))
  assert.equal(dirname(realpathSync(stage.path)), root)
  t.after(() => stage.remove())
  return stage.path
}

test('Agent 缓存只写入有效路径和标识，覆盖和清空时不留下临时文件', windows, async t => {
  const local = temporary(t)
  assert.deepEqual(await loadAgentCache(local), {})
  assert.deepEqual(readdirSync(local), [])
  assert.equal(await saveAgentCache(local, {
    ...sample, broken: { file: 'relative.cmd', stamp: '1' },
    codex: { file: 'D:\\bin\\codex.exe', stamp: 'xx', command: 'private' },
  }), true)
  assert.deepEqual(await loadAgentCache(local), {
    ...sample, codex: { file: 'D:\\bin\\codex.exe', stamp: 'xx' },
  })
  const directory = join(local, 'YY-Research', 'AgentCache')
  assert.doesNotMatch(readFileSync(join(directory, 'paths.json'), 'utf8'), /private|broken/)
  assert.equal(await saveAgentCache(local, {}), true)
  assert.deepEqual(await loadAgentCache(local), {})
  assert.deepEqual(readdirSync(directory), ['paths.json'])
})

test('Agent 缓存忽略损坏、超限和硬链接文件，拒绝写入链接目录', windows, async t => {
  const local = temporary(t)
  const directory = join(local, 'YY-Research', 'AgentCache')
  mkdirSync(directory, { recursive: true })
  const file = join(directory, 'paths.json')
  writeFileSync(file, 'invalid')
  assert.deepEqual(await loadAgentCache(local), {})
  writeFileSync(file, JSON.stringify(sample) + ' '.repeat(65536))
  assert.deepEqual(await loadAgentCache(local), {})
  assert.equal(await saveAgentCache(local, sample), false)
  writeFileSync(file, JSON.stringify(sample))
  linkSync(file, join(local, 'hardlink'))
  assert.deepEqual(await loadAgentCache(local), {})
  assert.equal(await saveAgentCache(local, {}), false)
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(sample))
  const linked = join(local, 'alias')
  const target = join(local, 'target')
  mkdirSync(join(target, 'child'), { recursive: true })
  symlinkSync(target, linked, 'junction')
  assert.equal(await saveAgentCache(join(linked, 'child'), sample), false)
  assert.deepEqual(readdirSync(join(target, 'child')), [])
})
