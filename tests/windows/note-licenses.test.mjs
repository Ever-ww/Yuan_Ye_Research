import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { verifyNoteLicenses, verifyNoteLicenseSource } from '../../scripts/note-licenses.mjs'

const root = resolve(import.meta.dirname, '../..')
const source = join(root, 'backend/src/note/frontend/vendor')

test('Note ships reviewed notices for the dependencies inside Mermaid and other browser bundles', () => {
  const text = readFileSync(verifyNoteLicenseSource(root), 'utf8')
  const entries = [...text.matchAll(/^(\S+) \| Mermaid 11\.12\.2 \| (\S+\.mjs)$/gm)].map(row => row[1])
  assert.equal(new Set(entries).size, 54)
  for (const pkg of ['cytoscape@3.33.1', 'd3-selection@3.0.0', 'd3-array@2.12.1', 'd3-array@3.2.4']) {
    assert.ok(entries.includes(pkg), pkg)
  }
  for (const marker of ['The Cytoscape Consortium', 'Mike Bostock', 'PostCSS', 'Andrey Sitnik',
    '@vue/reactivity@3.1.5', 'vis-data@7.1.7', 'Permission to use, copy, modify']) {
    assert.ok(text.includes(marker), marker)
  }
})

test('Note rejects modified terms and unreviewed bundle contents', {
  skip: !existsSync(join(source, 'MANIFEST.json')) && 'Run npm run setup:note for the local browser bundle'
}, t => {
  const scratch = resolve(tmpdir())
  const app = mkdtempSync(join(scratch, 'yy-test-note-license-'))
  t.after(() => {
    assert.equal(dirname(app), scratch)
    rmSync(app, { recursive: true, force: true })
  })
  const note = join(app, 'runtime/yy-note')
  const vendor = join(note, '_internal/frontend/vendor')
  const copy = join(note, 'THIRD_PARTY_BUNDLED.txt')
  mkdirSync(note, { recursive: true })
  writeFileSync(join(note, 'LICENSES.md'), readFileSync(join(root, 'README.md'), 'utf8') +
    '\nTHIRD_PARTY_NOTICES.md\nTHIRD_PARTY_BUNDLED.txt\n')
  const notices = readFileSync(verifyNoteLicenseSource(root), 'utf8')
  writeFileSync(copy, notices.replaceAll('Mike Bostock', ''))
  assert.throws(() => verifyNoteLicenses(app), /上游声明/)
  writeFileSync(copy, notices.replace(/\r?\n/g, '\r\n'))
  cpSync(source, vendor, {
    recursive: true,
    filter: path => !/\/mermaid\/chunks\/(mermaid\.core|mermaid\.esm)$/.test(path.replaceAll('\\', '/')),
  })
  verifyNoteLicenses(app)
  writeFileSync(join(vendor, 'mermaid/chunks/mermaid.esm.min/unreviewed-123.mjs'), '')
  assert.throws(() => verifyNoteLicenses(app), /许可清单不匹配/)
})
