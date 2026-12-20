import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import ts from 'typescript'

const root = resolve(import.meta.dirname, '../..')
const python = join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')

// Include type imports, dynamic imports and CommonJS requires. URL strings for
// other plugins' public HTTP APIs are deliberately outside this check.
test('前端插件和 Orca 脚本只引用自己的实现与 YY 公共代码', () => {
  const violations = []
  function check(folder, plugins, owner) {
    for (const file of readdirSync(folder, { recursive: true })) {
      if (!/\.(?:ts|cjs|mjs)$/.test(file)) continue
      // Only scan authored code. Note's downloaded browser packages include bundled ESM.
      if (file.startsWith(join('frontend', 'vendor') + sep)) continue
      const source = join(folder, file)
      const imports = ts.preProcessFile(readFileSync(source, 'utf8'), true, true).importedFiles
      for (const { fileName } of imports) {
        if (!fileName.startsWith('.')) continue
        const target = resolve(dirname(source), fileName)
        const name = plugins.find(plugin => target.startsWith(plugin + sep))
        if (name && name !== owner) violations.push(relative(root, source) + ' → ' + fileName)
      }
    }
  }
  const front = join(root, 'frontend/src')
  const back = join(root, 'backend/src')
  const plugins = readdirSync(join(front, 'plugins'), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => join(front, 'plugins', entry.name))
  const workers = ['read', 'write', 'note', 'skills'].map(name => join(back, name))
  for (const plugin of plugins) check(plugin, plugins, plugin)
  for (const worker of workers) check(worker, workers, worker)
  check(join(front, 'shared'), plugins)
  check(join(back, 'orca'), workers)
  assert.deepEqual(violations, [])
})

test('各 Python 服务可单独导入，YY 公共包不依赖任何插件', {
  skip: !existsSync(python) && '请先运行 npm run setup:write',
}, () => {
  for (const owner of ['yy', 'read', 'write', 'skills']) {
    execFileSync(python, ['-I', '-B', '-c', `
import importlib, pkgutil, sys
sys.path.insert(0, sys.argv[1])
owner = sys.argv[2]
for plugin in ('read', 'write', 'skills'):
    if plugin != owner:
        sys.modules[plugin] = None
package = importlib.import_module(owner)
for entry in pkgutil.walk_packages(package.__path__, owner + '.'):
    importlib.import_module(entry.name)
`, join(root, 'backend/src'), owner], { windowsHide: true })
  }
})
