import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { packageNote } from './package-note-windows.mjs'
import { packageDesktop, publishDesktop } from './package-desktop-windows.mjs'
import { buildUninstaller } from './build-uninstaller.mjs'
import { installRuntimeLicenses, verifyRuntimeLicenses } from './runtime-licenses.mjs'
import { verifyPackageLicenses } from './license-audit.mjs'
import { verifyPackageFonts } from './font-audit.mjs'

if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) {
  throw new Error('请使用 Windows x64 或 ARM64 的 Node.js 打包。')
}
const root = fileURLToPath(new URL('../', import.meta.url))
// The stable Windows x64 download contains both entry points. ARM64 keeps
// the browser launcher until its Electron runtime has been verified.
const desktop = process.arch === 'x64'
if (desktop) await import('./setup-desktop.mjs')
const windows = process.env.SystemRoot
const csc = ['Framework64', 'Framework']
  .map(folder => join(windows, 'Microsoft.NET', folder, 'v4.0.30319', 'csc.exe')).find(existsSync)
if (!csc) throw new Error('打包需要 Windows .NET Framework 的 C# 编译器。')

const cache = join(root, '.cache')
const release = resolve(process.env.YY_PACKAGE_DIR || join(root, 'release'))
mkdirSync(cache, { recursive: true })
mkdirSync(release, { recursive: true })
const stage = mkdtempSync(join(cache, 'package-'))
const product = 'YY-Research'
const folder = join(stage, product)
const app = join(folder, 'app')
const name = product + '-Windows-' + process.arch + '.zip'

function copy(source, dest) {
  if (!lstatSync(source).isFile()) throw Error('便携包只接受普通文件：' + source)
  cpSync(source, dest)
}
function freeze(python, service, entry, options, extra = {}) {
  const env = { ...process.env, PYINSTALLER_CONFIG_DIR: join(stage, 'pyinstaller'), PYTHONNOUSERSITE: '1' }
  for (const key of Object.keys(env)) if (/^(?:PYTHONPATH|PYTHONHOME)$/i.test(key)) delete env[key]
  execFileSync(python, [
    '-B', '-s', '-m', 'PyInstaller', '--onedir', '--noupx', '--name', service, '--log-level', 'WARN',
    '--distpath', join(app, 'runtime'), '--workpath', join(stage, 'work'), '--specpath', stage,
    '--collect-submodules', 'uvicorn', ...options, entry,
  ], { cwd: stage, windowsHide: true, stdio: 'inherit', env: { ...env, ...extra } })
}
function licenses(python, site, suffix = '') {
  installRuntimeLicenses(folder, python, site, suffix)
  // Note is frozen first. The Read environment supplies shared build tools.
  if (!suffix) verifyRuntimeLicenses(folder)
}

try {
  if (desktop) await packageDesktop({ root, folder, copy })
  // Bundle the application and the optional form helper, never the entire checkout.
  mkdirSync(join(app, 'runtime'), { recursive: true })
  cpSync(process.execPath, join(app, 'runtime/node.exe'))
  cpSync(join(dirname(process.execPath), 'LICENSE'), join(app, 'runtime/LICENSE'))
  const include = entry => copy(join(root, entry), join(app, entry))
  for (const file of ['COPYRIGHT.md', 'THIRD_PARTY.md']) copy(join(root, file), join(folder, file))
  include('download-orca.cmd')
  include('scripts/launch-yy.mjs')
  for (const file of ['uninstall.ps1','uninstall-cron.mjs','uninstall-catalog.mjs','uninstall-third-party.ps1'])
    include(join('scripts',file))
  for (const [name, files] of [
    ['sirv', ['build.mjs']], ['@polka/url', ['build.mjs']],
    ['mrmime', ['index.mjs', 'license']], ['totalist', ['sync/index.mjs', 'dist/index.mjs', 'license']],
  ]) for (const file of ['package.json', ...files]) include(join('node_modules', name, file))
  const dist = join(root, 'dist')
  cpSync(dist, join(app, 'dist'), { recursive: true, filter: path => {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) throw Error('dist 中不允许链接。')
    const file = relative(dist, path).replaceAll('\\', '/')
    if (stat.isDirectory()) return !file || file === 'assets' || /^pdfjs(?:\/[a-z_]+)?$/.test(file)
      || file === 'fonts' || file === 'fonts/liberation-sans'
    return /^(?:index\.html|[\w-]+-LICENSE[\w.-]*\.txt)$/.test(file) ||
      /^fonts\/(?:NOTICE\.md|OFL-1\.1\.txt|LICENSE_FOXIT|liberation-sans\/LICENSE_LIBERATION)$/.test(file) ||
      /^assets\/[\w.-]+-[\w-]{8}\.(?:m?js|css|png|svg|woff2?|ttf)$/.test(file) ||
      /^pdfjs\/(?:[a-z_]+\/)?(?:LICENSE[\w.-]*|[\w.-]+\.(?:ttf|bcmap|icc|pfb|wasm|js))$/.test(file)
  } })
  // The Python implementations are frozen. Only include Node worker bridges,
  // the Windows helper and the three built-in skill descriptors alongside them.
  for (const [dir, files] of [
    ['', ['python-proxy.mjs', 'read-proxy.mjs', 'shared-skills.mjs', 'skill-paths.mjs',
      'skills-proxy.mjs', 'workspace.mjs', 'write-proxy.mjs']],
    ['yy', ['diagnostics.mjs', 'installation.mjs', 'uninstall.mjs', 'workspace-control.cjs']],
    ['orca', ['agent-cache.mjs', 'agent-diagnostics.mjs', 'agent-launch.mjs', 'agent-probe.mjs',
      'agent-registry.mjs', 'bot-creator.mjs', 'bot.cjs', 'orca-bot-options.cjs',
      'orca-commands.cjs', 'orca-images.cjs', 'orca-journal.cjs', 'orca-live-text.cjs', 'orca-live.cjs',
      'orca-prompts.cjs', 'orca-steer.cjs', 'orca-switch.cjs', 'orca-workspace.cjs', 'project-observer.cjs',
      'service.mjs', 'side-chat.mjs', 'skill-projects.mjs', 'skills-agent.mjs', 'status.mjs', 'windows.mjs']],
    ['read', ['orca-bot.cjs']],
    ['write', ['orca-recovery.cjs', 'orca-tools.cjs', 'orca-writer.cjs']],
    ['note', ['agent-creation.mjs', 'agent-mcp.mjs', 'agent-orca.mjs', 'agent-prompt.mjs', 'agent.mjs',
      'automation-files.mjs', 'automations.mjs', 'paper-presence.mjs', 'diary-binding.mjs', 'diary-cron.mjs', 'diary-history.mjs',
      'diary-prompt.mjs', 'markdown-binding.mjs', 'paper-subscription.mjs', 'paper-evidence.mjs', 'service.mjs',
      'skill-binding.mjs']],
  ]) for (const file of files) include(join('backend/src', dir, file))
  for (const file of ['orca/windows.ps1', 'orca/download.ps1', 'yy/skills/yy-note-read/SKILL.md',
    'note/skills/notediscovery-markdown/SKILL.md', 'note/skills/yy-agent-diary/SKILL.md',
    'note/skills/yy-agent-diary/scripts/diary.mjs']) include(join('backend/src', file))
  // Keep the unpacked browser extension next to the launcher, outside the web root.
  const helper = 'extensions/xiaoshi-form'
  for (const file of ['manifest.json', 'content.js', 'README.md']) {
    cpSync(join(root, helper, file), join(folder, helper, file))
  }
  const python = join(root, '.venv/Scripts/python.exe')
  if (!existsSync(python)) throw new Error('请先执行 npm run setup:read -- --package。')
  packageNote({ root, stage, app, copy, freeze, licenses })
  freeze(python, 'yy-read', join(root, 'backend/src/serve-read.py'), [
    '--collect-data', 'tzdata', '--hidden-import', 'anyio._backends._asyncio',
    ...['catalog.json.gz', 'manifest.json', 'source.txt'].flatMap(file => [
      '--add-data', join(root, 'backend/src/skills/bundled', file) + ';skills/bundled',
    ]),
  ])
  licenses(python, join(root, '.venv/Lib/site-packages'))
  cpSync(join(root, 'node_modules/vite/LICENSE.md'), join(app, 'LICENSES.md'))
  writeFileSync(join(folder, '使用说明.txt'), '\uFEFF' + [
    'Windows 10/11。使用前请阅读 COPYRIGHT.md 和 THIRD_PARTY.md，其中包含微软运行时条款和第三方许可索引。',
    ...(desktop ? [
      '完整解压后双击 YY-Research.exe 启动桌面版。点 × 可选择退出或收起到托盘，也可勾选「记住我的选择」。右键托盘图标，在「关闭窗口时」中更改。',
      '桌面端退出会停止当前 YY 工作台及托管的后台，包括先从 Web 入口启动的工作台。连接的网页也会断开。',
      '检测到任务、实时连接或无法确认状态时，自动退出前会再次询问。请先保存工作，按 Ctrl+Q 或右键托盘图标选择「退出 YY」。',
      '如需单独使用浏览器版，可双击 YY-Research-Web.exe。使用期间保留启动窗口，关闭启动窗口或按 Ctrl+C 退出浏览器版后台。',
      '桌面版与浏览器共用科研资料，分别保存界面偏好和配对状态。卸载会保留 %LOCALAPPDATA%\\YY-Research\\Desktop 中的桌面浏览数据。',
      'Electron 和 Chromium 的许可声明见同目录的 LICENSE 和 LICENSES.chromium.html。',
    ] : ['完整解压后双击 YY-Research.exe。使用期间保留启动窗口。关闭启动窗口或按 Ctrl+C 退出。']),
    '卸载前先备份。请在设置的「存储与卸载」打开向导，或退出后双击 Uninstall.exe。默认保留科研资料、技能和独立软件。',
    desktop ? '工作台运行时也可用浏览器访问 http://127.0.0.1:5173/ 。' : '浏览器未打开时，请访问 http://127.0.0.1:5173/ 。',
    '五个插件均随包提供，解压后无需安装 Python、uv 或 Node.js。Orca 和 LaTeX 编译器按需另装。',
    'Note 使用独立服务，笔记保存在 %LOCALAPPDATA%\\YY-Research\\Note。小记、只读 MCP 和每日总结按需连接本机 Orca。',
    'Skills 可离线搜索附带的公共目录。更新目录、预览和下载需要联网。启用第三方技能前，请先检查其指令与脚本。',
    '第三方声明见 app\\LICENSES.md、app\\dist、app\\runtime\\licenses、app\\runtime\\LICENSE 和 app\\runtime\\yy-note\\LICENSES.md。',
    '字体来源、版权声明及完整许可见 app\\dist\\fonts\\NOTICE.md 及其同目录文件。',
    'Read 内置 Python 服务。首次打开 Read 后，可在文献库上传 PDF、双击阅读及划词翻译。',
    'Write 可新建论文或导入 ZIP 模板。项目位于 %LOCALAPPDATA%\\YY-Research\\Write。',
    '若未安装 TeX，可在 Write 的 PDF 预览区或编译时一键下载安装 TinyTeX。请预留 2 GB 空间，只编译可信模板。',
    '若要卸载，在「设置 → 存储与卸载」的本机向导单独勾选「卸载由 YY 安装的 TinyTeX」。未核实来源的安装会保留。',
    '文献和书签保存在 %LOCALAPPDATA%\\YY-Research\\Read。打开「设置 → Read」选择并配置翻译服务，保存后立即生效。',
    '启动 Orca 后在 Read 翻译栏选「Orca · 小译」。没有同名 Bot 时可使用内置小译，也可点击「创建 Bot」，核对信息并确认「连接并创建」。小译推理强度固定为 Low。',
    '在 PDF 中选中文字后可以复制、高亮、创建小释或向它提问。问答可收起、逐页查看和删除。小释沿用 Orca 中的模型、权限与推理设置。',
    '点击「创建小释」可直接填写表单。确认「连接并创建」后，YY 使用一次独立的本机配对并尝试撤销。首次对话可能计费。使用已配对的浏览器和表单助手时，也可选「使用原生表单」。',
    '可选的「YY 小释表单助手」为小释预填名称和身份。在 Edge 或 Chrome 扩展管理页选择「加载已解压的扩展程序」，选中 extensions\\xiaoshi-form 文件夹。安装步骤见该文件夹的 README.md。',
    '已有小译时，右键「小译」→「Bot 设置…」→「权限」，选择「请求批准」。使用提供 Low 推理强度的模型，在 YY 中点「重新检测」。',
    '点小译旁边的插头可切换实时译文。单独授权本机运行时配对后，新选段会按 Orca 的正文更新显示。如异常退出，可在 Orca 的「共享此电脑」中撤销。',
    '根据 Agent 页提示下载、安装或点击「启动 Orca 后台」。可勾选「同时打开 Orca 桌面端」，两个界面共用本机服务。',
    'Agent 直接使用本机 Orca 自带的网页。升级 Orca 后重启后台并刷新 YY 即可。',
    '首次使用请点「连接本机 Orca」，授权当前浏览器在本机执行命令。已有访问链接时也可选「手动配对」。',
    '手动配对时可点卡片右上角「返回本机连接」。已配对可展开「已有配对？」并选择「使用已有连接」。',
    '如果 Orca 仍显示配对表单，再点一次左侧已选中的 Agent 返回本机连接页，也可在「插件 → Agent」中点「打开连接页」。',
    '若先打开了 Orca 桌面端，保存工作后点「一键切换到后台」，YY 会请求桌面端正常退出并自动配对。已有连接可直接复用。',
    '仅在 YY 启动的本机后台需要手动配对时，才在本机 PowerShell 运行下列命令。',
    '若安装在其他位置，请将路径替换为对应安装目录下的 resources\\bin\\orca.cmd。',
    '& "$env:LOCALAPPDATA\\Programs\\Orca\\resources\\bin\\orca.cmd" pair --environment local --address 127.0.0.1',
    '此命令会产生访问链接。只粘贴到你自己的 Agent 配对框，请勿将链接发给他人。',
    '关闭或刷新网页不会停止服务。退出 YY 启动窗口时会停止本次 YY 启动的无窗口 Orca 后台。',
    '请先保存工作并等待任务完成。独立启动、已打开桌面窗口或无法确认身份的实例会保留。',
    '从左下角「插件 → Agent」可查看前端来源和服务状态。YY 只管理本项目启动的后台。',
    '从左下角「设置 → Agent」可查看 Orca 桌面版本和 Agent 程序位置。点「查看全部 47 项」可按名称或 ID 搜索，Windows 支持检测其中 46 项。',
    '若路径失效，点「打开 Orca 桌面端」，在「设置 → AI 能力 → 代理」展开对应 Agent，重置「命令」后返回复检。',
    '设置页只检查本机配置和文件，不启动 Agent。启动或重启 Orca 后台时，YY 会按需运行版本检查，复用已验证的路径，仅为 Orca 后台补充 PATH。',
    '停止和重启将直接结束后台进程，可能中断任务。请保存工作后再确认。',
  ].join('\r\n'))
  execFileSync(csc, [
    '/nologo', '/codepage:65001', '/target:exe', '/optimize+', '/out:' + join(folder, desktop ? 'YY-Research-Web.exe' : 'YY-Research.exe'),
    join(root, 'scripts/YY-Research.cs'),
  ], { stdio: 'inherit' })
  buildUninstaller({root, folder, stage, csc})
  verifyPackageFonts(folder)
  verifyPackageLicenses(folder)
  execFileSync(join(windows, 'System32/tar.exe'), ['-a', '-cf', name, product], {
    cwd: stage, stdio: 'inherit',
  })
  if (desktop) await publishDesktop({ folder, release, name })
  else renameSync(join(stage, name), join(release, name))
  console.log(join(release, name))
} finally {
  if (dirname(stage) === cache) rmSync(stage, { recursive: true, force: true })
}
