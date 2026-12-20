import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const win = process.platform === 'win32'
const options = { cwd: root, windowsHide: true }
const available = (cmd, ...args) => spawnSync(cmd, args, { ...options, stdio: 'ignore' }).status === 0
const flag = name => process.argv.includes(name)
const portable = flag('--uv') && process.argv[process.argv.indexOf('--uv') + 1]

function run(step, command, ...args) {
  const result = spawnSync(command, args, { ...options, stdio: 'inherit' })
  if (result.status !== 0) throw new Error(step + '失败。' + (result.error?.message ?? '请检查上方错误和网络或代理设置。'))
}

// Validate the interpreter, pinned packages and imports. A copied marker alone is insufficient
// when a project has moved, dependencies disappeared or the base Python was uninstalled.
const probe = [
  'import sys, os, json, importlib, importlib.metadata as metadata',
  'assert sys.prefix != sys.base_prefix and os.path.samefile(sys.prefix, sys.argv[1])',
  'assert sys.version_info >= (3, 10)',
  'for name, version in json.loads(sys.argv[2]):',
  '    assert metadata.version(name) == version',
  'for module in sys.argv[3:]: importlib.import_module(module)',
].join('\n')

export function preparePython({ name, directory, requirements, modules, marker, assets }) {
  try {
    const folder = join(root, directory)
    const python = join(folder, win ? 'Scripts/python.exe' : 'bin/python')
    const deps = readFileSync(join(root, requirements), 'utf8')
    const stamp = join(folder, marker)
    const signature = assets ? deps + '\n' + readFileSync(join(root, assets.lock), 'utf8') : deps
    const versions = [...deps.matchAll(/^([\w.-]+)(?:\[[^\]]+\])?==([^\s#]+)/gm)].map(m => [m[1], m[2]])
    const check = (...imports) => existsSync(python) &&
      available(python, '-I', '-B', '-c', probe, folder, JSON.stringify(imports.length ? versions : []), ...imports)
    const ready = flag('--if-needed') && check(...modules)
    if (!ready) {
      // Ask the Windows launcher for its verified uv, only when packages are actually needed.
      if (flag('--bootstrap')) { process.exitCode = 10; return }
      if (existsSync(folder) && (lstatSync(folder).isSymbolicLink() ||
          (!existsSync(join(folder, 'pyvenv.cfg')) && readdirSync(folder).length))) {
        throw new Error(directory + ' 不是项目的 Python 虚拟环境。请先将它移到其他位置。')
      }
      const packages = ['-r', requirements]
      if (flag('--package')) packages.push('pyinstaller==6.22.3')
      const create = !check()
      const uv = portable || (available('uv', '--version') && 'uv')
      console.log('正在准备 ' + name + ' 的独立 Python 环境…')
      if (uv) {
        const cache = join(root, '.cache')
        process.env.UV_CACHE_DIR = portable ? join(cache, 'uv') : process.env.UV_CACHE_DIR ?? join(cache, 'uv')
        if (portable) {
          Object.assign(process.env, {
            UV_PYTHON_INSTALL_DIR: join(cache, 'python'), UV_PYTHON_INSTALL_REGISTRY: '0',
            UV_PYTHON_INSTALL_BIN: '0', UV_PYTHON_NO_REGISTRY: '1', UV_VENV_CLEAR: '0',
          })
        }
        if (create) {
          // The pinned Note dependencies include Windows x64 wheels for 3.12.
          // ARM64 uses Windows' x64 emulation for this interpreter as well.
          const version = portable ? 'cpython-3.12-windows-x86_64-none' : assets ? '>=3.10,<3.13' : '3.13'
          if (portable) {
            run('下载项目 Python 3.12', uv, 'python', 'install', '--no-config', '--no-bin', '--no-registry', version)
          }
          run('创建 ' + directory, uv, 'venv', '--allow-existing', '--python', version,
            ...(portable ? ['--no-config', '--no-project', '--managed-python', '--no-python-downloads'] : []), directory)
        }
        if (!check()) throw new Error('无法验证 ' + directory + ' 中的独立 Python。请检查目录权限。')
        run('安装 Python 依赖', uv, 'pip', 'install', '--python', python, ...packages)
      } else {
        // Keep the existing manual npm setup commands usable on systems with Python alone.
        if (create) {
          const launcher = win ? (available('py', '--version') ? 'py' : 'python') : 'python3'
          run('创建 ' + directory, launcher, ...(launcher === 'py' ? ['-3'] : []), '-m', 'venv', directory)
        }
        if (!check()) throw new Error('请使用 Python 3.10+，或在 Windows 上双击 YY-Research.cmd 自动准备。')
        run('安装 Python 依赖', python, '-m', 'pip', 'install', ...packages)
      }
      if (!check(...modules)) throw new Error('Python 依赖校验失败，请检查版本和文件是否完整。')
    }
    if (assets) {
      const vendor = ['-I', '-B', join(root, assets.script)]
      if (!available(python, ...vendor, '--check')) {
        run('下载 Note 页面资源', python, ...vendor)
        run('校验 Note 页面资源', python, ...vendor, '--check')
      }
    }
    if (!existsSync(stamp) || readFileSync(stamp, 'utf8') !== signature) writeFileSync(stamp, signature)
    if (!ready) console.log(name + ' 的 Python 环境已就绪。')
  } catch (error) {
    console.error(name + ' 准备失败。' + error.message)
    process.exitCode = 1
  }
}
