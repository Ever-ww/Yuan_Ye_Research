import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import test from 'node:test'
import { verifyPublicCatalog } from '../../scripts/license-audit.mjs'

test('发布目录校验拒绝未识别许可的仓库或技能简介，并校验摘要', t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'YY-rights-'))
  t.after(() => temp.remove())
  const run = (license, repo, skill) => {
    const bytes = gzipSync(JSON.stringify({repos:[{repo:'sample/package', description:repo, license,
      skills:[{name:'demo', description:skill}]}]}))
    writeFileSync(join(temp.path, 'catalog.json.gz'), bytes)
    writeFileSync(join(temp.path, 'manifest.json'), JSON.stringify({
      count:1, packages:1, described:Number(!!skill), bytes:bytes.length,
      sha256:createHash('sha256').update(bytes).digest('hex')
    }))
    verifyPublicCatalog(temp.path)
  }
  run('MIT', 'test', 'test')
  run('', '', '')
  run('CC-BY-NC-4.0', '', '')
  for (const id of ['CC-BY-NC-4.0', 'CC BY-ND 4.0', 'PolyForm-Noncommercial-1.0.0']) {
    assert.throws(() => run(id, '', 'restricted'), /受限/)
  }
  assert.throws(() => run('NOASSERTION', 'restricted', ''), /许可不明/)
  assert.throws(() => run('', '', 'restricted'), /许可不明/)
  writeFileSync(join(temp.path, 'catalog.json.gz'), 'changed')
  assert.throws(() => verifyPublicCatalog(temp.path), /清单不一致/)
})
