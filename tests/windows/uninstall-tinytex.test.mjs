import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempDisposableSync, readFileSync,
  realpathSync, renameSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { buildUninstaller } from '../../scripts/build-uninstaller.mjs'

const root = resolve(import.meta.dirname, '../..')
const python = join(root, '.venv/Scripts/python.exe')
const receipt = '.yy-tinytex-install.dat'
const engine = 'bin/windows/pdflatex.exe'

test('TinyTeX 安装凭证与 Windows 卸载向导互认', {
  skip: process.platform !== 'win32' || (!existsSync(python) && '请先运行 setup:write'),
  timeout: 90000,
}, async t => {
  const temp = realpathSync(tmpdir())
  const stage = mkdtempDisposableSync(join(temp, 'yy-tex-test-'))
  t.after(() => {
    assert.equal(dirname(realpathSync(stage.path)), temp)
    stage.remove()
  })
  function put(dir, path, content = 'fixture') {
    const file = join(dir, path)
    mkdirSync(dirname(file), { recursive:true })
    writeFileSync(file, content)
    return file
  }
  const folder = join(stage.path, 'portable')
  put(folder, 'YY-Research.exe')
  put(folder, 'app/scripts/launch-yy.mjs')
  const csc = ['Framework64','Framework'].map(dir =>
    join(process.env.SystemRoot, 'Microsoft.NET', dir, 'v4.0.30319/csc.exe')).find(existsSync)
  buildUninstaller({ root, folder, stage:stage.path, csc })

  function fixture(name, managed = true) {
    const base = join(stage.path, name)
    const data = join(base, 'local/YY-Research')
    const tools = join(data, 'Tools')
    const tex = join(tools, 'TinyTeX')
    const staged = join(tools, 'stage')
    put(staged, '.tinytex')
    put(staged, engine)
    put(staged, 'texmf-dist/用户 宏包.sty')
    put(staged, 'texmf-local/other.sty')
    mkdirSync(join(staged, 'empty'))
    if (managed) {
      // Use the real Python producer, then publish by rename as Write does.
      execFileSync(python, ['-I','-B','-c', [
        'import sys, pathlib, threading',
        'sys.path.insert(0, sys.argv[1])',
        'from write.tex_receipt import write_receipt',
        'write_receipt(pathlib.Path.cwd(), threading.Event())',
      ].join('\n'), join(root, 'backend/src')], {cwd:staged, windowsHide:true})
      assert.ok(existsSync(join(staged, receipt)))
    }
    renameSync(staged, tex)
    const preserved = [
      put(base, 'local/TinyTeX/' + engine),
      put(base, 'user/.cache/TinyTeX/' + engine),
      put(tools, 'another-tool/file'),
      put(data, 'Write/projects/main.tex'),
    ]
    function run(...args) {
      const output = execFileSync(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
        ['-NoLogo','-NoProfile','-NonInteractive','-STA','-ExecutionPolicy','Bypass','-File',
          join(import.meta.dirname, 'uninstall-tinytex-fixture.ps1'), '-Case', name, ...args],
        {cwd:stage.path, windowsHide:true, encoding:'utf8',
          env:Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^YY_/i.test(key)))})
      for (const file of preserved) assert.equal(readFileSync(file, 'utf8'), 'fixture', file)
      return JSON.parse(output)
    }
    return {tex, base, data, run}
  }

  await t.test('识别已安装工具链，向导默认不选中，清理缓存时保留', () => {
    const {tex, run} = fixture('Defaults')
    assert.equal(run().managed, true)
    for (const file of [receipt, engine, '.tinytex']) assert.ok(existsSync(join(tex, file)))
  })
  await t.test('明确卸载时移除未修改的工具链和凭证，保留其他 TeX 和用户资料', () => {
    const {tex, run} = fixture('Remove')
    const result = run()
    assert.equal(result.managed, true)
    assert.equal(result.partial, false)
    assert.ok(!existsSync(tex))
  })
  await t.test('旧版仅有检测记录或安装凭证损坏时拒绝删除', () => {
    const old = fixture('Legacy', false)
    put(old.data, 'installation-manifest.json', JSON.stringify({
      version:1, installers:[], orca:{source:'unknown'}, tinytex:{source:'existing'},
    }))
    const corrupt = fixture('Corrupt')
    const bytes = readFileSync(join(corrupt.tex, receipt))
    bytes[bytes.length - 1] ^= 1
    put(corrupt.tex, receipt, bytes)
    for (const {tex, run} of [old, corrupt]) {
      assert.equal(run().managed, false)
      assert.equal(readFileSync(join(tex, engine), 'utf8'), 'fixture')
    }
  })
  await t.test('确认后再次核对根目录身份和凭证', () => {
    for (const name of ['ReplaceRoot','ReplaceReceipt']) {
      const {tex, run} = fixture(name)
      const result = run()
      assert.equal(result.managed, true)
      assert.equal(result.partial, true)
      assert.equal(readFileSync(join(tex, engine), 'utf8'), 'fixture')
    }
  })
  await t.test('文件占用时保留凭证，解除占用后可再次核对并卸载', () => {
    const {tex, run} = fixture('Retry')
    assert.equal(run('-LockEngine').partial, true)
    assert.ok(existsSync(join(tex, receipt)))
    assert.ok(existsSync(join(tex, engine)))
    assert.deepEqual(run(), {managed:true, partial:false})
    assert.ok(!existsSync(tex))
  })
  await t.test('保留新增、已修改、同内容替换的文件以及硬链接和联接目标', () => {
    const {tex, base, run} = fixture('Changed')
    const extra = put(tex, 'extra.tex', 'user')
    const edited = put(tex, 'texmf-dist/用户 宏包.sty', 'changed')
    const marker = join(tex, '.tinytex')
    renameSync(marker, join(base, 'old-marker'))
    put(tex, '.tinytex')
    const linked = join(tex, engine)
    const other = join(base, 'outside.exe')
    linkSync(linked, other)
    const dir = join(tex, 'texmf-local')
    const outside = join(base, 'outside')
    renameSync(dir, outside)
    symlinkSync(outside, dir, 'junction')
    assert.equal(run().managed, true)
    assert.equal(readFileSync(extra, 'utf8'), 'user')
    assert.equal(readFileSync(edited, 'utf8'), 'changed')
    assert.equal(readFileSync(marker, 'utf8'), 'fixture')
    assert.equal(lstatSync(linked).nlink, 2)
    assert.equal(readFileSync(other, 'utf8'), 'fixture')
    assert.ok(lstatSync(dir).isSymbolicLink())
    assert.equal(readFileSync(join(outside, 'other.sty'), 'utf8'), 'fixture')
  })
})
