import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = fileURLToPath(new URL('../node_modules/', import.meta.url))
const supplement = 'frontend-LICENSES.txt'
const editorPackages = [
  'codemirror', 'crelt', 'style-mod', 'w3c-keyname', '@marijn/find-cluster-break',
  '@lezer/common', '@lezer/highlight', '@lezer/lr', '@codemirror/autocomplete', '@codemirror/commands',
  '@codemirror/language', '@codemirror/legacy-modes', '@codemirror/lint', '@codemirror/search',
  '@codemirror/state', '@codemirror/streamparser', '@codemirror/view',
]

function licenses() {
  // Published npm files can themselves contain third-party code. Preserve the
  // reviewed notices even if such dependencies are absent from package-lock.
  const notice = readFileSync(new URL('../resources/licenses/frontend/' + supplement, import.meta.url), 'utf8')
    .replaceAll('\r\n', '\n')
  if (createHash('sha256').update(notice).digest('hex') !==
    'bf31009ebfae655aee171de04a5b6e4340bdbca834533b1a0e79d0f3cde36e87')
    throw Error('前端第三方声明发生变化，请核对上游许可和组件版本。')
  const texts = new Map([[supplement, notice]])
  for (const name of ['lucide', 'marked', 'dompurify', 'katex']) {
    texts.set(name + '-LICENSE.txt', readFileSync(join(modules, name, 'LICENSE'), 'utf8'))
  }
  texts.set('dompurify-LICENSE-MPL.txt', readFileSync(join(modules, 'dompurify/LICENSE-MPL'), 'utf8'))
  texts.set('codemirror-LICENSES.txt', editorPackages.map(name =>
    name + '\n' + readFileSync(join(modules, name, 'LICENSE'), 'utf8')).join('\n'))
  return texts
}

export function installFrontendLicenses(dist) {
  for (const [name, text] of licenses()) writeFileSync(join(dist, name), text)
}

function verifyCopy(root, target, source) {
  if (!readFileSync(join(root, target)).equals(readFileSync(join(modules, source)))) {
    throw Error('第三方许可内容不匹配：' + target)
  }
}

function checkCoreJS(file, version) {
  const text = readFileSync(file, 'utf8')
  const embedded = [...text.matchAll(/zloirock\/core-js\/blob\/v([\d.]+)\/LICENSE/g)]
  if (!embedded.length || embedded.some(match => match[1] !== version)) {
    throw Error('内嵌 core-js 版本与许可声明不匹配，请复核 ' + file)
  }
}

export function verifyDistFrontendLicenses(dist) {
  for (const [name, text] of licenses()) {
    if (readFileSync(join(dist, name), 'utf8') !== text) throw Error('前端许可内容不匹配：' + name)
  }
  for (const folder of ['', 'cmaps', 'iccs', 'wasm']) {
    for (const file of readdirSync(join(modules, 'pdfjs-dist', folder))) {
      if (file.startsWith('LICENSE')) {
        verifyCopy(dist, join('pdfjs', folder, file), join('pdfjs-dist', folder, file))
      }
    }
  }
  const assets = join(dist, 'assets')
  const files = readdirSync(assets)
  // PDF.js legacy embeds a copy in each of the main module and the worker.
  for (const pattern of [/^pdf-[\w-]+\.js$/, /^pdf\.worker\.min-[\w-]+\.mjs$/]) {
    const matches = files.filter(name => pattern.test(name))
    if (!matches.length) throw Error('缺少 PDF.js 构建产物，请核对前端许可。')
    for (const name of matches) checkCoreJS(join(assets, name), '3.51.0')
  }
}

export function verifyPackageFrontendLicenses(root) {
  const app = join(root, 'app')
  verifyDistFrontendLicenses(join(app, 'dist'))
  checkCoreJS(join(app, 'runtime/yy-note/_internal/frontend/vendor/vis-network/vis-network.min.js'), '3.33.0')
  verifyCopy(app, 'LICENSES.md', 'vite/LICENSE.md')
  for (const name of ['mrmime', 'totalist']) {
    verifyCopy(app, 'node_modules/' + name + '/license', name + '/license')
  }
  for (const name of ['sirv', '@polka/url']) {
    const pkg = JSON.parse(readFileSync(join(app, 'node_modules', name, 'package.json'), 'utf8'))
    if (pkg.name !== name || pkg.license !== 'MIT' || pkg.author?.name !== 'Luke Edwards') {
      throw Error('本地静态服务许可发生变化，请核对 ' + name)
    }
  }
}
