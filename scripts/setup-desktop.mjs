import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Keep the Electron runtime optional for people using the web entry.
const root = fileURLToPath(new URL('../', import.meta.url))
const folder = join(root, 'node_modules/electron')
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).devDependencies.electron
if (process.platform !== 'win32') throw Error('目前的桌面启动器支持 Windows。')
if (!existsSync(join(folder, 'install.js')) ||
    JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')).version !== version)
  throw Error('请先安装锁定的项目开发依赖。')

const binary = join(folder, 'dist/electron.exe')
const stamp = join(folder, 'dist/version')
const ready = () => existsSync(binary) && existsSync(stamp) &&
  readFileSync(stamp, 'utf8').trim().replace(/^v/, '') === version && existsSync(join(folder, 'path.txt'))
if (!ready()) {
  console.log('正在下载并校验 Electron ' + version + '，首次启动可能需要几分钟…')
  const env = { ...process.env, electron_config_cache: join(root, '.cache/electron') }
  // Use the checksums distributed with the pinned npm dependency.
  delete env.electron_use_remote_checksums
  delete env.npm_config_electron_use_remote_checksums
  execFileSync(process.execPath, [join(folder, 'install.js')], { cwd: root, env, stdio: 'inherit', windowsHide: true })
  if (!ready()) throw Error('Electron 未准备完成，请重新安装开发依赖。')
}
