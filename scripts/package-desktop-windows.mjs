import { createHash } from 'node:crypto'
import { closeSync, createReadStream, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

// npm's target architecture can differ from that of the Node running this build.
function checkElectron(executable) {
  if (!existsSync(executable)) throw Error('缺少 Electron 运行环境，请先安装项目开发依赖。')
  const file = openSync(executable, 'r')
  try {
    const header = Buffer.alloc(6)
    readSync(file, header, 0, 4, 0x3c)
    const offset = header.readUInt32LE(0)
    if (readSync(file, header, 0, 6, offset) !== 6 ||
        header.readUInt32LE(0) !== 0x4550 || header.readUInt16LE(4) !== 0x8664)
      throw Error('桌面版需要 Windows x64 的 Electron。')
  } finally { closeSync(file) }
}

export async function packageDesktop({ root, folder, copy }) {
  const dist = join(root, 'node_modules/electron/dist')
  const executable = join(dist, 'electron.exe')
  checkElectron(executable)
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const version = readFileSync(join(dist, 'version'), 'utf8').trim().replace(/^v/, '')
  if (version !== pkg.devDependencies.electron) throw Error('Electron 运行环境与项目锁定版本不一致。')

  // Keep the stock runtime and notices, excluding default_app.asar and any
  // local app overrides. Stage before building the uninstaller inventory.
  const target = join(folder, 'YY-Research.exe')
  copy(executable, target)
  for (const name of [
    'LICENSE', 'LICENSES.chromium.html', 'version', 'chrome_100_percent.pak', 'chrome_200_percent.pak',
    'd3dcompiler_47.dll', 'dxcompiler.dll', 'electron_wer.dll', 'ffmpeg.dll', 'icudtl.dat', 'resources.pak',
    'snapshot_blob.bin', 'v8_context_snapshot.bin', 'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll',
  ]) copy(join(dist, name), join(folder, name))
  for (const name of readdirSync(join(dist, 'locales'))) {
    if (/^[\w-]+\.pak$/.test(name)) copy(join(dist, 'locales', name), join(folder, 'locales', name))
  }
  const app = join(folder, 'resources/app')
  const source = join(root, 'desktop')
  const logo = join(app, 'yy-logo.png')
  copy(join(root, 'frontend/src/assets/yy-logo.png'), logo)
  for (const name of ['main.cjs', 'navigation.cjs', 'workspace.cjs', 'close-action.cjs']) copy(join(source, name), join(app, name))
  writeFileSync(join(app, 'package.json'), JSON.stringify({
    name: 'yy-research-desktop', productName: 'YY-Research', version: pkg.version, main: 'main.cjs',
  }, null, 2) + '\n')
  const { brandDesktop } = await import('./brand-desktop.mjs')
  await brandDesktop(target, logo, pkg.version)
}

export async function publishDesktop({ folder, release, name }) {
  const stage = dirname(folder)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(join(stage, name))) hash.update(chunk)
  const checksums = 'SHA256SUMS.txt'
  writeFileSync(join(stage, checksums), hash.digest('hex') + '  ' + name + '\r\n', 'ascii')
  // A previously unpacked build can contain local edits. Never merge builds
  // or recursively remove an existing installation to publish a new one.
  const target = join(release, basename(folder))
  if (existsSync(target)) {
    if (!lstatSync(target).isDirectory()) throw Error('桌面版输出路径不是普通目录。')
    const previous = target + '-previous-' + Date.now()
    renameSync(target, previous)
    console.log('上一次桌面版目录已保留在 ' + previous)
  }
  renameSync(folder, target)
  renameSync(join(stage, name), join(release, name))
  renameSync(join(stage, checksums), join(release, checksums))
  console.log(join(target, 'YY-Research.exe'))
}
