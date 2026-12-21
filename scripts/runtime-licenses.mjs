import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'

const sources = join(import.meta.dirname, '../resources/licenses/runtime')
const staticFiles = ['EXPAT-COPYING.txt', 'LIBMPDEC-LICENSE.txt', 'NOTICE.md']
const certifi = ['__init__.py', 'core.py', '__main__.py']
const systemDLL = /^(?:(?:api|ext)-ms-win-.+|ucrtbase)\.dll$/i
const vcDLL = /^(?:vcruntime|msvcp|concrt)\d+[\w.]*\.dll$/i
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex')

function copy(src, dest) {
  if (!lstatSync(src).isFile()) throw Error('运行库声明仅接受普通文件：' + src)
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(src, dest)
}

// Only the licence subtrees of installed wheel metadata. Do not include
// RECORD, direct_url.json, arbitrary package data or build-machine paths.
function copyNotices(site, target) {
  for (const info of readdirSync(site, { withFileTypes: true })) {
    if (!info.isDirectory() || !info.name.endsWith('.dist-info')) continue
    const base = join(site, info.name)
    for (const file of readdirSync(base, { recursive: true, withFileTypes: true })) {
      const path = join(file.parentPath, file.name)
      const name = relative(base, path)
      if (file.isFile() && /^(?:licen[cs]es?|copying|notice|copyright)(?:[._-]|[\\/]|$)/i.test(name))
        copy(path, join(target, info.name, name))
    }
  }
}

function runtimeFiles(runtime, service) {
  const dir = join(runtime, service, '_internal')
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(file => systemDLL.test(file.name) || vcDLL.test(file.name))
    .map(file => join(file.parentPath, file.name))
}

export function installRuntimeLicenses(root, python, site, suffix = '') {
  const runtime = join(root, 'app/runtime')
  const service = suffix ? 'yy-note' : 'yy-read'
  const output = join(runtime, 'licenses', suffix)
  const probe = [
    'import json,sys,pyexpat,_decimal',
    'print(json.dumps([sys.base_prefix, sys.version.split()[0], pyexpat.EXPAT_VERSION, _decimal.__libmpdec_version__]))',
  ].join('\n')
  const [base, version, expat, libmpdec] = JSON.parse(execFileSync(python,
    ['-I', '-B', '-X', 'utf8', '-c', probe], { encoding: 'utf8', windowsHide: true }))
  const license = join(base, 'LICENSE.txt')
  const terms = readFileSync(license, 'utf8')
  copy(license, join(output, 'Python.txt'))
  copyNotices(site, join(output, 'packages'))

  // PyInstaller may pick up a Windows SDK or Performance Toolkit from PATH.
  // Only prune files in this build's private staging directory. Windows 10+
  // supplies the UCRT. Retain VC runtime files solely from the interpreter.
  const vc = {}
  for (const file of runtimeFiles(runtime, service)) {
    const name = basename(file)
    if (systemDLL.test(name)) {
      unlinkSync(file)
      continue
    }
    const origin = [join(base, name), join(base, 'DLLs', name)].find(existsSync)
    if (!origin || !terms.includes('Microsoft Distributable Code'))
      throw Error('请核实 Python 所附的 Visual C++ 运行库来源和分发条款：' + name)
    if (hash(file) !== hash(origin)) throw Error('运行库与 Python 发行版不一致：' + name)
    vc[name] = hash(origin)
  }
  writeFileSync(join(output, 'python-runtime.json'), JSON.stringify({ version, expat, libmpdec, vc }, null, 2) + '\n')
  if (suffix) return

  // package-note-windows.mjs uses this same setuptools when freezing Note.
  copyNotices(join(site, 'setuptools/_vendor'), join(output, 'setuptools-vendor'))
  for (const file of staticFiles) copy(join(sources, file), join(output, file))
  copy(join(import.meta.dirname, '../node_modules/dompurify/LICENSE-MPL'), join(output, 'certifi/MPL-2.0.txt'))
  for (const name of certifi) copy(join(site, 'certifi', name), join(output, 'certifi', name))
  if (hash(join(site, 'certifi/cacert.pem')) !== hash(join(runtime, 'yy-read/_internal/certifi/cacert.pem')))
    throw Error('证书数据与 certifi 源文件不符。')
}

export function verifyRuntimeLicenses(root) {
  const runtime = join(root, 'app/runtime')
  const output = join(runtime, 'licenses')
  for (const name of staticFiles) {
    if (hash(join(output, name)) !== hash(join(sources, name))) throw Error('运行库许可不完整：' + name)
  }
  for (const [service, suffix] of [['yy-read', ''], ['yy-note', 'note']]) {
    const dir = join(output, suffix)
    const { expat, libmpdec, vc } = JSON.parse(readFileSync(join(dir, 'python-runtime.json'), 'utf8'))
    const terms = readFileSync(join(dir, 'Python.txt'), 'utf8')
    if (!terms.includes('Python Software Foundation')) throw Error('缺少 Python 许可：' + service)
    if (expat !== 'expat_2.4.7' && !terms.includes('Expat maintainers'))
      throw Error('请更新对应版本的 Expat 许可：' + expat)
    if (libmpdec !== '2.5.1' && !terms.includes('Stefan Krah'))
      throw Error('请更新对应版本的 libmpdec 许可：' + libmpdec)
    const files = new Map(Object.entries(vc))
    for (const file of runtimeFiles(runtime, service)) {
      const name = basename(file)
      if (systemDLL.test(name)) throw Error('Windows 10/11 便携包不应包含系统 DLL：' + name)
      if (hash(file) !== files.get(name) || !terms.includes('Microsoft Distributable Code'))
        throw Error('VC 运行库与 Python 发行版记录不符：' + name)
      files.delete(name)
    }
    if (files.size) throw Error('缺少 Python 所附的 VC 运行库：' + service)
  }
  const vendor = join(output, 'setuptools-vendor')
  for (const pkg of ['more_itertools', 'wheel', 'tomli', 'jaraco_context', 'jaraco_functools', 'jaraco.text', 'backports.tarfile']) {
    const dir = readdirSync(vendor).find(name => name.startsWith(pkg + '-') && name.endsWith('.dist-info'))
    if (!dir || !readdirSync(join(vendor, dir), { recursive: true }).some(path =>
      /(?:^|[\\/])LICENSE(?:\.txt)?$/i.test(path) && readFileSync(join(vendor, dir, path), 'utf8').includes('Permission is hereby granted')))
      throw Error('缺少 setuptools 内置依赖的许可：' + pkg)
  }
  for (const name of [...certifi, 'MPL-2.0.txt']) {
    if (!lstatSync(join(output, 'certifi', name)).size) throw Error('缺少 certifi 源文件：' + name)
  }
  if (!existsSync(join(runtime, 'yy-read/_internal/certifi/cacert.pem'))) throw Error('缺少 certifi 证书数据。')
}
