import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempDisposableSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

// Deliberately separate from npm test. Run only against our own release source
// zip, produced by git archive, with all dependency caches initially empty.
test('Windows 源码包，无系统开发工具或已有环境时双击准备全部插件', {
  timeout: 1_500_000, skip: process.platform !== 'win32',
}, async t => {
  const zip = resolve(process.env.YY_SOURCE_ARCHIVE || '.cache/release-source.zip')
  const system = join(process.env.SystemRoot, 'System32')
  const temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), 'YY 源码-'))
  t.after(()=>temp.remove())
  execFileSync(join(system,'tar.exe'),['-xf',zip,'-C',temp.path],{windowsHide:true})
  const entries = readdirSync(temp.path)
  const root = entries.length === 1 ? join(temp.path,entries[0]) : temp.path
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|WINDIR|PATHEXT|TEMP|TMP|COMSPEC|PROGRAMFILES|PROGRAMFILES\(X86\)|PROCESSOR_ARCHITECTURE|SYSTEMDRIVE|HTTPS?_PROXY|NO_PROXY)$/i.test(key)))
  Object.assign(env, {
    PATH:[system,process.env.SystemRoot,join(system,'WindowsPowerShell/v1.0')].join(';'),
    USERPROFILE:temp.path, HOME:temp.path, APPDATA:join(temp.path,'Roaming'), LOCALAPPDATA:join(temp.path,'Local'),
    npm_config_cache:join(temp.path,'npm'), YY_SETUP_ONLY:'1', YY_NO_OPEN:'1', YY_NOTE_ORCA_DISABLED:'1',
    YY_SKILLS_CATALOG_REPO:'', YY_WRITE_ORCA_DISABLED:'1', YY_READ_ORCA_DISABLED:'1',
  })
  for(const name of ['READ','WRITE','NOTE','SKILLS']) {
    env['YY_'+name+'_DATA'] = join(temp.path,'测试数据',name)
    env['YY_'+name+'_PORT'] = '0'
  }
  const options = {cwd:root,env,windowsHide:true,timeout:1_200_000,stdio:['ignore','inherit','inherit']}
  for (const file of ['.cache','node_modules','.venv','.venv-note','dist','.git']) {
    assert.equal(existsSync(join(root,file)),false,file)
  }
  assert.ok(existsSync(join(root,'YY-Research.cmd')))
  execFileSync(join(system,'cmd.exe'),['/d','/c','YY-Research.cmd'],options)
  for(const file of ['dist/index.html','.venv/Scripts/python.exe','.venv-note/Scripts/python.exe',
    'backend/src/note/frontend/vendor/MANIFEST.json']) assert.ok(existsSync(join(root,file)),file)
  const cache = join(root,'.cache')
  const runtime = readdirSync(cache).find(file=>/^node-v.*-win-(x64|arm64)$/.test(file))
  assert.ok(runtime,'The downloaded Node runtime was not found')
  // Bind ephemeral ports and use only the isolated archive and its dependencies.
  execFileSync(join(cache,runtime,'node.exe'),['--input-type=module','-e', [
    "import assert from 'node:assert/strict'",
    "import { createServer } from 'node:http'",
    "import { once } from 'node:events'",
    "import { createWorkspaceMiddleware } from './backend/src/workspace.mjs'",
    "const app = createWorkspaceMiddleware()",
    "const server = createServer((req,res)=>app(req,res,()=>res.writeHead(404).end()))",
    "server.listen(0,'127.0.0.1')",
    "await once(server,'listening')",
    "const origin='http://127.0.0.1:'+server.address().port",
    "try {",
    "  for (const id of ['read','write','note','skills']) {",
    "    const res = await fetch(origin+'/api/yy/services/'+id,{method:'POST',headers:{origin,'x-yy-action':'1','content-type':'application/json'},body:JSON.stringify({action:'start'})})",
    "    const state=await res.json()",
    "    assert.equal(state.state,'running',id+': '+state.detail)",
    "    console.log('OK',id,state.address)",
    "  }",
    "  assert.equal((await fetch(origin+'/api/write/sample').then(r=>r.json())).main,'main.tex')",
    "  assert.ok((await fetch(origin+'/api/skills/catalog').then(r=>r.json())).total>0)",
    "} finally {server.close();server.closeAllConnections();await app.shutdown()}",
  ].join('\n')],{...options,timeout:150000})
  // A second click must also work if the internet disappears.
  Object.assign(env,{npm_config_offline:'true',UV_OFFLINE:'1',HTTPS_PROXY:'http://127.0.0.1:1'})
  execFileSync(join(system,'cmd.exe'),['/d','/c','YY-Research.cmd'],{...options,timeout:90000})
})
