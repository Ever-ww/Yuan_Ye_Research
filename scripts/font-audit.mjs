import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const sources = fileURLToPath(new URL('../resources/fonts/', import.meta.url))
const notices = ['OFL-1.1.txt', 'NOTICE.md', 'LICENSE_FOXIT', 'liberation-sans/LICENSE_LIBERATION']
const note = 'app/runtime/yy-note/_internal/frontend/vendor/mathjax/output/chtml/fonts/woff-v2/'

export function installFontNotices(dist) {
  for (const name of notices) {
    const dest = join(dist, 'fonts', name)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(sources, name), dest)
  }
}

// The reviewed inventory is committed separately. Never regenerate it from
// a candidate build: a dependency update must not approve its own new fonts.
function expectedFiles(packaged) {
  const lock = JSON.parse(readFileSync(join(sources, 'checksums.json'), 'utf8'))
  const expected = new Map()
  const dist = packaged ? 'app/dist/' : ''
  for (const [name, digest] of Object.entries(lock.katex)) expected.set(dist + 'assets/' + name, digest)
  for (const [name, digest] of Object.entries(lock.pdfjs)) expected.set(dist + 'pdfjs/standard_fonts/' + name, digest)
  for (const name of notices) expected.set(dist + 'fonts/' + name, lock.notices[name])
  if (packaged) {
    for (const [name, digest] of Object.entries(lock.note)) expected.set(note + name, digest)
  }
  return expected
}

function verify(root, packaged) {
  const remaining = expectedFiles(packaged)
  let count = 0
  function inspect(relative) {
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
      const file = relative + entry.name
      if (entry.isDirectory()) {
        inspect(file + '/')
        continue
      }
      if (!entry.isFile()) throw Error('字体检查不接受链接或特殊文件：' + file)
      // Only the generated Vite suffix may vary. Paths and contents both matter.
      const key = file.replace(/(^|\/)assets\/(KaTeX_[\w-]+)-[\w-]{8}\.(ttf|woff2?)$/, '$1assets/$2.$3')
      const font = /\.(?:ttf|ttc|otf|otc|woff2?|eot|pf[ab])$/i.test(file)
      if (remaining.has(key)) {
        const digest = createHash('sha256').update(readFileSync(join(root, file))).digest('hex')
        if (digest !== remaining.get(key)) throw Error('字体或许可内容与审核记录不符：' + file)
        remaining.delete(key)
        if (font) count++
      } else if (font) {
        throw Error('发现未审核或重复的字体：' + file)
      } else if (/\.(?:css|html?|m?js)$/i.test(file)) {
        const text = readFileSync(join(root, file), 'utf8')
        // PDF.js also has an empty prefix for fonts extracted from the user's
        // PDF at run time. Only block a literal payload in bundled resources.
        if (/data:(?:font\/[^,;]+|application\/(?:x-)?(?:font[^,;]*|woff2?|ttf|opentype))[^,\s]*,[\w+/%]/i.test(text))
          throw Error('发现未审核的内嵌字体：' + file)
      }
    }
  }
  inspect('')
  if (remaining.size) throw Error('缺少已审核的字体或许可：' + [...remaining.keys()].join('、'))
  return count
}

export const verifyDistFonts = dist => verify(dist, false)
export const verifyPackageFonts = root => verify(root, true)

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const count = verifyDistFonts(fileURLToPath(new URL('../dist/', import.meta.url)))
  console.log('已核对前端字体及许可，字体文件共 ' + count + ' 个。')
}
