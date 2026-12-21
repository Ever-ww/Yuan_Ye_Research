import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { verifyNoteLicenses, verifyNoteLicenseSource } from './note-licenses.mjs'

// Build in Note's isolated interpreter. The newer FastAPI, Starlette and
// pydantic from the Read/Write environment cannot be put on Note's path.
function buildTools(root, stage) {
  const site = join(root, '.venv/Lib/site-packages')
  const tools = join(stage, 'freezer')
  mkdirSync(tools)
  const modules = new Set(['PyInstaller', '_pyinstaller_hooks_contrib', 'altgraph', 'win32ctypes',
    'ordlookup', 'pefile.py', 'peutils.py', 'setuptools', '_distutils_hack', 'packaging', 'tzdata'])
  for (const name of readdirSync(site)) {
    if (!modules.has(name) && !/^(?:pyinstaller|pyinstaller_hooks_contrib|pywin32_ctypes|pefile|altgraph|setuptools|packaging)-[\d.]+\.dist-info$/.test(name)) continue
    cpSync(join(site, name), join(tools, name), {
      recursive: true, filter: file => !file.endsWith('__pycache__') && !file.endsWith('.pyc'),
    })
  }
  return tools
}

function assets(note, target, copy) {
  for (const file of [
    'VERSION', 'frontend/app.js', 'frontend/bridge.js', 'frontend/editor-markdown-continue.js',
    'frontend/favicon.svg', 'frontend/index.html', 'frontend/login.html', 'frontend/logo.svg',
    'frontend/manifest.json', 'frontend/markdown-preview.css', 'frontend/sw.js',
    'plugins/note_stats.py', 'plugins/research_notes.py', 'plugins/research_guide.md',
  ]) copy(join(note, file), join(target, file))
  for (const dir of ['themes', 'locales']) {
    for (const name of readdirSync(join(note, dir))) {
      if (dir === 'themes' ? /^[a-z][a-z-]+\.css$/.test(name) : /^[a-z]{2}-[A-Z]{2}\.json$/.test(name))
        copy(join(note, dir, name), join(target, dir, name))
    }
  }

  const vendor = join(note, 'frontend/vendor')
  const output = join(target, 'frontend/vendor')
  const lock = JSON.parse(readFileSync(join(note, 'scripts/vendor_lock.json'), 'utf8'))
  const manifest = JSON.parse(readFileSync(join(vendor, 'MANIFEST.json'), 'utf8'))
  for (const [name, {version, hashes}] of Object.entries(lock)) {
    const item = manifest.packages[name]
    if (item?.version !== version) throw Error('Note 依赖版本不匹配，请重新运行 npm run setup:note。')
    copy(join(vendor, name, 'LICENSE'), join(output, name, 'LICENSE'))
    for (const [path, hash] of Object.entries(hashes)) {
      if (item.hashes[path] !== hash) throw Error('Note 依赖清单与锁文件不一致。')
      if (path === 'tarball') continue
      const file = join(vendor, name, path)
      if (createHash('sha256').update(readFileSync(file)).digest('hex') !== hash)
        throw Error('Note 前端资源校验失败：' + name + '/' + path)
      copy(file, join(output, name, path))
    }
  }
  // Only the known npm entry points and their runtime chunks, not the entire
  // writable vendor tree or locally cached archives and source maps.
  for (const file of ['MANIFEST.json', 'THIRD_PARTY_NOTICES.md',
    'mathjax/tex-mml-chtml.js', 'mermaid/mermaid.esm.min.mjs']) copy(join(vendor, file), join(output, file))
  for (const [dir, match] of [
    ['mathjax/input/tex/extensions', /^[\w-]+\.js$/],
    // The two YY Vector files were already checked and copied from the lock.
    ['mathjax/output/chtml/fonts/woff-v2', /^(?!MathJax_Vector-)[\w-]+\.woff$/i],
    ['mermaid/chunks/mermaid.esm.min', /^[\w.-]+-[A-Z0-9]+\.mjs$/],
  ]) {
    for (const name of readdirSync(join(vendor, dir))) {
      if (match.test(name)) copy(join(vendor, dir, name), join(output, dir, name))
    }
  }

  // Local config.yaml may contain authentication secrets, paths or a public
  // share host. Use clean loopback defaults; the worker sets its own secret.
  writeFileSync(join(target, 'config.yaml'), JSON.stringify({
    app: { name: 'NoteDiscovery' }, server: { host: '127.0.0.1', allowed_origins: [], debug: false },
    storage: {}, search: { enabled: true }, ui: { default_theme: 'light', autosave_delay_ms: 1000 },
    authentication: { enabled: false }, mcp: { enabled: false },
  }, null, 2))
}

export function packageNote({ root, stage, app, copy, freeze, licenses }) {
  const notices = verifyNoteLicenseSource(root)
  const src = join(root, 'backend/src')
  const note = join(src, 'note')
  const python = join(root, '.venv-note/Scripts/python.exe')
  execFileSync(process.execPath, [join(root, 'scripts/setup-note.mjs'), '--if-needed'], {
    cwd: root, windowsHide: true, stdio: 'inherit',
  })
  freeze(python, 'yy-note', join(root, 'scripts/package-note-worker.py'), [
    '--paths', note, '--paths', src, '--hidden-import', 'note.__main__',
    '--hidden-import', 'backend.main', '--hidden-import', 'xiaoji_mcp',
    '--hidden-import', 'backend.read_notes', '--hidden-import', 'backend.vault_register',
    '--hidden-import', 'anyio._backends._asyncio', '--collect-data', 'limits',
  ], { PYTHONPATH: buildTools(root, stage) })
  const dest = join(app, 'runtime/yy-note/_internal')
  assets(note, dest, copy)
  licenses(python, join(root, '.venv-note/Lib/site-packages'), 'note')
  const text = readFileSync(join(root, 'README.md'), 'utf8')
  const license = text.match(/MIT License\s+Copyright \(c\) 2025 Gamosoft\s+Copyright \(c\) 2026 Steph Ango \(@kepano\)[\s\S]*?SOFTWARE\./)
  if (!license) throw Error('未找到 NoteDiscovery 与 Markdown 技能的许可声明。')
  copy(notices, join(dirname(dest), 'THIRD_PARTY_BUNDLED.txt'))
  writeFileSync(join(dirname(dest), 'LICENSES.md'), '# NoteDiscovery 与 obsidian-markdown（YY 适配版）\n\n' + license[0] +
    '\n\n[Note 前端直接依赖和许可证](_internal/frontend/vendor/THIRD_PARTY_NOTICES.md)\n\n' +
    '[浏览器库内嵌组件的版权与许可](THIRD_PARTY_BUNDLED.txt)\n')
  verifyNoteLicenses(app)
}
