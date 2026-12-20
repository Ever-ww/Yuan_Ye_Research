import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'

// Never take package names or command arguments from a paper or a TeX log.
const packages = {
  ieeetran: ['IEEEtran.cls', 'IEEEtran.bst'],
  algorithms: ['algorithm.sty', 'algorithmic.sty'],
  float: ['float.sty'],
  multirow: ['multirow.sty'],
  subfig: ['subfig.sty'],
  sttools: ['stfloats.sty'],
  cite: ['cite.sty'],
  orcidlink: ['orcidlink.sty'],
  caption: ['subcaption.sty', 'caption.sty'],
  changes: ['changes.sty'],
  xkeyval: ['xkeyval.sty'],
  xstring: ['xstring.sty'],
  ulem: ['ulem.sty'],
  todonotes: ['todonotes.sty'],
  truncate: ['truncate.sty'],
  grfext: ['grfext.sty'],
  pgf: ['tikz.sty'],
  fp: ['fp.sty'],
  etoolbox: ['etoolbox.sty'],
  hyperref: ['hyperref.sty'],
  xcolor: ['xcolor.sty'],
  amsmath: ['amsmath.sty'],
  amsfonts: ['amsfonts.sty'],
  graphics: ['graphicx.sty'],
  tools: ['array.sty', 'verbatim.sty'],
  url: ['url.sty'],
}
const bin = fileURLToPath(new URL('../.cache/TinyTeX/bin/windows/', import.meta.url))
const check = join(bin, 'kpsewhich.exe')
const repo = 'https://mirrors.tuna.tsinghua.edu.cn/CTAN/systems/texlive/tlnet'

function fail(message) {
  console.error(message)
  process.exit(1)
}
if (process.platform !== 'win32' || !existsSync(check) || !existsSync(join(bin, 'tlmgr.bat'))) {
  fail('没有找到 Windows 项目缓存 .cache/TinyTeX。若使用其他 TeX 发行版，请通过它的包管理器安装 ' +
       Object.keys(packages).join('、') + '。')
}
const system = join(process.env.SystemRoot, 'System32')
const env = { ...process.env }
const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH') || 'PATH'
env[pathKey] = [bin, env[pathKey]].join(delimiter)
const options = { cwd: bin, windowsHide: true, encoding: 'utf8', env }
function missing() {
  return Object.keys(packages).filter(name => packages[name].some(file => {
    const lookup = spawnSync(check, [file], options)
    return lookup.status !== 0 || !lookup.stdout.trim()
  }))
}
const names = missing()
if (names.length) {
  const where = name => spawnSync(join(system, 'where.exe'), [name], options).stdout?.trim().split(/\r?\n/) || []
  // Git for Windows ships GnuPG but usually does not add it to PATH.
  const gitDirs = where('git.exe').filter(Boolean).map(git => join(dirname(dirname(git)), 'usr', 'bin'))
  const bundled = gitDirs.find(dir => existsSync(join(dir, 'gpg.exe')))
  if (!where('gpg.exe').some(Boolean)) {
    if (!bundled) fail('无法验证 TeX Live 仓库签名。请先安装 GnuPG 或 Git for Windows。')
    env[pathKey] += delimiter + bundled
  }
  env.TL_GNUPG = 'gpg'
  console.log('将为项目 TinyTeX 补齐 ' + names.join('、'))
  const result = spawnSync(join(system, 'cmd.exe'), [
    '/d', '/c', 'tlmgr.bat', '--repository', repo, '--verify-repo=all', 'install', ...names,
  ], { ...options, stdio: 'inherit' })
  if (result.status !== 0) fail('宏包安装未完成，请检查上方的网络、签名验证或 TeX Live 版本提示。')
  const stillMissing = missing()
  if (stillMissing.length) fail('仍未找到以下包提供的文件，请检查 TinyTeX 安装。' + stillMissing.join('、'))
}
console.log('项目 TinyTeX 已具备 IEEE 模板常用依赖。回到 Write 重新编译即可。')
