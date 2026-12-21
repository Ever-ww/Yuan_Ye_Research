import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import config from '../../vite.config.mjs'
import { verifyDistFrontendLicenses, verifyPackageFrontendLicenses } from '../../scripts/frontend-licenses.mjs'

function fixture(t) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'yy-frontend-licenses-'))
  t.after(() => tmp.remove())
  const app = join(tmp.path, 'app')
  const dist = join(app, 'dist')
  const copy = (source, target) => {
    const path = join(app, target)
    mkdirSync(dirname(path), { recursive: true })
    copyFileSync(new URL('../../node_modules/' + source, import.meta.url), path)
  }
  copy('pdfjs-dist/legacy/build/pdf.mjs', 'dist/assets/pdf-abcdefgh.js')
  copy('pdfjs-dist/legacy/build/pdf.worker.min.mjs', 'dist/assets/pdf.worker.min-abcdefgh.mjs')
  config.plugins.find(plugin => plugin.name === 'yy-read-pdf-resources').writeBundle({ dir: dist })
  return { root: tmp.path, app, dist, copy }
}

test('编译时保留第三方授权正文，拦截损坏的声明与内嵌版本变化', t => {
  const { dist } = fixture(t)
  const file = join(dist, 'frontend-LICENSES.txt')
  const notice = readFileSync(file, 'utf8')
  for (const key of ['3.33.0', '3.51.0', 'CoreJS Company', 'Sebastian McKenzie', 'Facebook, Inc.',
    'sirv', '@polka/url', 'Luke Edwards']) assert.ok(notice.includes(key), key)
  assert.equal(notice.match(/Permission is hereby granted/g).length, 5)
  writeFileSync(file, notice.slice(0, -80))
  assert.throws(() => verifyDistFrontendLicenses(dist), /frontend-LICENSES/)
  writeFileSync(file, notice)
  const worker = join(dist, 'assets/pdf.worker.min-abcdefgh.mjs')
  writeFileSync(worker, readFileSync(worker, 'utf8').replace('v3.51.0/LICENSE', 'v3.51.1/LICENSE'))
  assert.throws(() => verifyDistFrontendLicenses(dist), /core-js.*worker/)
})

test('便携包核对 Note 的内嵌版本、Vite 与静态服务许可', t => {
  const { app, root, copy } = fixture(t)
  copy('vite/LICENSE.md', 'LICENSES.md')
  for (const name of ['mrmime/license', 'totalist/license', '@polka/url/package.json', 'sirv/package.json']) {
    copy(name, 'node_modules/' + name)
  }
  const vis = join(app, 'runtime/yy-note/_internal/frontend/vendor/vis-network/vis-network.min.js')
  mkdirSync(dirname(vis), { recursive: true })
  writeFileSync(vis, 'https://github.com/zloirock/core-js/blob/v3.33.0/LICENSE')
  verifyPackageFrontendLicenses(root)
  writeFileSync(vis, 'https://github.com/zloirock/core-js/blob/v3.34.0/LICENSE')
  assert.throws(() => verifyPackageFrontendLicenses(root), /core-js.*vis-network/)
  writeFileSync(vis, 'https://github.com/zloirock/core-js/blob/v3.33.0/LICENSE')
  writeFileSync(join(app, 'node_modules/@polka/url/package.json'), '{}')
  assert.throws(() => verifyPackageFrontendLicenses(root), /静态服务许可.*polka/)
})
