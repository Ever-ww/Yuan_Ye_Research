import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { buildUninstaller } from '../../scripts/build-uninstaller.mjs'

test('卸载文件边界、实际嵌入清单和用户保留项', {skip:process.platform!=='win32',timeout:60000}, t=>{
  const stage=mkdtempDisposableSync(join(realpathSync(tmpdir()),'yy-remove-test-'))
  t.after(()=>stage.remove())
  const root=resolve(import.meta.dirname,'../..')
  const folder=join(stage.path,'portable')
  const csc=['Framework64','Framework'].map(dir=>join(process.env.SystemRoot,'Microsoft.NET',dir,'v4.0.30319','csc.exe')).find(existsSync)
  const put=(name,content='data')=>{
    const file=join(stage.path,name)
    mkdirSync(dirname(file),{recursive:true})
    writeFileSync(file,content)
    return file
  }
  const run=mode=>execFileSync(join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoLogo','-NoProfile','-NonInteractive','-STA','-ExecutionPolicy','Bypass','-File',
      join(import.meta.dirname,'uninstall-fixture.ps1'),'-Test',mode],{cwd:stage.path,windowsHide:true})
  // A small stand-in under the shipped filename exercises the real process
  // check without ever starting a user's installed copy of the desktop app.
  const app=join(folder,'YY-Research.exe')
  put('portable/resources/app/main.cjs')
  const stub=put('fixture.cs','class Stub { static void Main(string[] args) { System.Threading.Thread.Sleep(int.Parse(args[0])); } }')
  execFileSync(csc,['/nologo','/target:winexe','/out:'+app,stub],{windowsHide:true})
  copyFileSync(app,join(stage.path,'YY-Research.exe'))
  const source=put('portable/app/scripts/launch-yy.mjs')
  put('portable/app/scripts/uninstall.ps1')
  const runtime=put('portable/app/runtime/node.exe')
  buildUninstaller({root,folder,stage:stage.path,csc})
  run('Desktop')
  const user=put('portable/app/个人资料/my-paper.tex')
  put('portable/app/scripts/launch-yy.mjs','user edit')
  const data='local/YY-Research/'
  const logs=put(data+'Logs/host-20.jsonl')
  const untouched=put(data+'Logs/notes.txt')
  const agent=put('outside/programs/codex.exe')
  const record=put(data+'AgentCache/paths.json', JSON.stringify({codex:{file:agent,stamp:'test'}}))
  const neighbor=put(data+'AgentCache/other.json')
  const secret=put(data+'Read/translation-settings/baidu.dat')
  const rating=put(data+'Read/easyscholar.dat')
  const token=put(data+'Skills/github.dat')
  const files=['Read/files/123.pdf','Read/library.sqlite3','Note/笔记.md','Write/projects/a.tex','Write/private/1/writer.sqlite3',
    'Skills/library/library.sqlite3'].map(file=>put(data+file))
  const outside=put('outside/preserved.md')
  symlinkSync(dirname(outside),join(stage.path,data,'Note','link'),'junction')
  const name='orca-windows-setup.exe'
  const signed=put('user/Downloads/'+name)
  const changed=put('user/Downloads/YY-1-2-'+name,'diff')
  const unknown=put('user/Downloads/YY-3-4-'+name)
  const birth=path=>Number(statSync(path,{bigint:true}).birthtimeNs/1000000n)
  const item={fileName:name,sha256:createHash('sha256').update('data').digest('hex'),size:4,createdMs:birth(signed)}
  const receipt=put(data+'installation-manifest.json',JSON.stringify({version:1,orca:{source:'yy'},tinytex:{source:'unknown'},
    installers:[item,{...item,fileName:'YY-1-2-'+name,createdMs:birth(changed)},
      {...item,fileName:'YY-3-4-'+name,createdMs:birth(unknown)-10000}]}))
  if (process.env.YY_TEST_SHOTS) {
    run('Draw')
    mkdirSync(join(root,'.cache'),{recursive:true})
    copyFileSync(join(stage.path,'preview.png'),join(root,'.cache/uninstall-wizard.png'))
  }
  run('Defaults')
  for(const path of [signed,logs,record]) assert.ok(!existsSync(path),path)
  for(const path of [agent,neighbor]) assert.ok(existsSync(path),path)
  assert.equal(JSON.parse(readFileSync(receipt)).installers.length,2)
  for(const path of [untouched,changed,unknown,secret,rating,token,outside,...files]) assert.ok(existsSync(path),path)
  run('Selected')
  for(const path of files) assert.ok(!existsSync(path),path)
  for(const path of [secret,rating,token,outside]) assert.ok(existsSync(path),path)
  run('Settings')
  for(const path of [secret,rating,token]) assert.ok(!existsSync(path),path)
  run('Application')
  for(const path of [source,user,outside]) assert.ok(existsSync(path),path)
  for(const path of [app,runtime,join(folder,'Uninstall.exe')]) assert.ok(!existsSync(path),path)
})
