import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { installFontNotices, verifyDistFonts, verifyPackageFonts } from '../../scripts/font-audit.mjs'
import { pdfStandardFonts } from '../../vite.config.mjs'

const project = fileURLToPath(new URL('../../', import.meta.url))
function fixture(t) {
  const stage = mkdtempDisposableSync(join(tmpdir(), 'yy-font-test-'))
  t.after(() => stage.remove())
  const dist = join(stage.path, 'app/dist')
  const pdf = join(dist, 'pdfjs/standard_fonts')
  const assets = join(dist, 'assets')
  mkdirSync(pdf, {recursive: true})
  mkdirSync(assets)
  installFontNotices(dist)
  for (const [name, source] of pdfStandardFonts) copyFileSync(source, join(pdf, name))
  const katex = join(project, 'node_modules/katex/dist/fonts')
  for (const file of readdirSync(katex)) {
    const output = file.replace(/\.(ttf|woff2?)$/, '-abcdefgh.$1')
    copyFileSync(join(katex, file), join(assets, output))
  }
  return {root: stage.path, dist, pdf, assets}
}

test('审核以实际文件内容为准，拒绝 PDF.js 随带的旧版 Liberation 字体和许可', t => {
  const {dist, pdf} = fixture(t)
  assert.equal(verifyDistFonts(dist), 74)
  for (const name of ['LICENSE_LIBERATION', 'LiberationSans-BoldItalic.ttf']) {
    const file = join(pdf, name)
    copyFileSync(join(project, 'node_modules/pdfjs-dist/standard_fonts', name), file)
    assert.throws(() => verifyDistFonts(dist), /内容与审核记录不符/)
    copyFileSync(pdfStandardFonts.get(name), file)
  }
  renameSync(join(dist, 'fonts/OFL-1.1.txt'), join(dist, 'missing.txt'))
  assert.throws(() => verifyDistFonts(dist), /缺少.*OFL-1\.1/)
})

test('拒绝没有声明的字体和静态内嵌字体，保留运行时 PDF 字体前缀', t => {
  const {root, dist, assets} = fixture(t)
  const sheet = join(assets, 'preview.css')
  writeFileSync(sheet, 'url(data:font/woff2;base64,d09GMgA=)')
  assert.throws(() => verifyDistFonts(dist), /未审核的内嵌字体/)
  writeFileSync(sheet, 'url(data:font/opentype;base64,)')
  assert.equal(verifyDistFonts(dist), 74)
  writeFileSync(join(root, 'app/extra.otf'), 'unlisted')
  assert.throws(() => verifyPackageFonts(root), /未审核或重复的字体/)
})

test('便携包必须包含 Note 的审核字体，普通版和粗体不可混用', t => {
  const {root} = fixture(t)
  assert.throws(() => verifyPackageFonts(root), /缺少.*MathJax_Vector-Regular/)
  const note = join(root, 'app/runtime/yy-note/_internal/frontend/vendor/mathjax/output/chtml/fonts/woff-v2')
  mkdirSync(note, {recursive: true})
  copyFileSync(join(project, 'backend/src/note/scripts/vector_fonts/YYVector-Bold.woff'),
    join(note, 'MathJax_Vector-Regular.woff'))
  assert.throws(() => verifyPackageFonts(root), /内容与审核记录不符.*MathJax_Vector-Regular/)
})
