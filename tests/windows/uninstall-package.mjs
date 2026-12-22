// Exercise the packaged inventory and self-removal on a fresh extraction.
// Never launch a user-facing wizard or inspect any existing installation.
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempDisposableSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

test('便携包内置卸载清单能完整移除临时副本，保留解压目录外的资料', {timeout:90000},t=>{
  const stage=mkdtempDisposableSync(join(realpathSync(tmpdir()),'yy-remove-test-'))
  t.after(()=>stage.remove())
  const zip=resolve(process.env.YY_PACKAGE_DIR || resolve(import.meta.dirname,'../../release'),
    'YY-Research-Windows-'+process.arch+'.zip')
  const system=join(process.env.SystemRoot,'System32')
  const root=join(stage.path,'YY-Research')
  const paper=join(stage.path,'paper.tex')
  writeFileSync(paper,'outside')
  execFileSync(join(system,'tar.exe'),['-xf',zip,'-C',stage.path],{windowsHide:true})
  assert.ok(existsSync(join(root,'Uninstall.exe')))
  execFileSync(join(system,'WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoLogo','-NoProfile','-NonInteractive','-STA','-ExecutionPolicy','Bypass','-File',
      join(import.meta.dirname,'uninstall-fixture.ps1'),'-Test','Bundle'],{cwd:stage.path,windowsHide:true})
  assert.ok(!existsSync(root))
  assert.ok(existsSync(paper))
})
