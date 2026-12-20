import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createToolReporter } from '../../backend/src/write/orca-tools.cjs'
import { createLiveText } from '../../backend/src/orca/orca-live-text.cjs'

const cwd = process.cwd()
const turnScope = {kind:'turn', turnItemId:'turn'}
const row = (command, head, itemId = 'id') => ({itemId,sequence:2,turnScope,
  body:{kind:'tool-call',name:'shell',state:'completed',input:{command,cwd},output:{head}}})

test('tool events require an accepted, matching submission and current primary turn',()=>{
  const chat = {sessionId:'branch',operationId:'o',fingerprint:'f',epoch:'e'}
  const reporter = createToolReporter(cwd, frame=>events.push(frame))
  const events = []
  const accept = createLiveText({chat,orcaSessionId:'branch'},'p',()=>assert.fail(),true,reporter)
  const submission = {clientMessageId:'o',payloadFingerprint:'f',dispatchState:'pending'}
  const page = {sessionId:'branch',epoch:'e',submissions:[submission],
    latestTurn:{itemId:'turn',turn:{state:'running',userItemId:'orca:o'}},
    items:[{itemId:'orca:o',sequence:1,turnScope,body:{kind:'message',role:'user',blocks:[{type:'text',text:'p'}]}},
      row('latexmk main.tex','completed')]}
  const snapshot = () => accept({type:'snapshot',sessionId:'branch',page})
  snapshot()
  submission.dispatchState = 'accepted'
  submission.payloadFingerprint = 'different'
  snapshot()
  submission.payloadFingerprint = 'f'
  page.latestTurn.itemId = 'other'
  snapshot()
  assert.deepEqual(events,[])
  page.latestTurn.itemId = 'turn'
  snapshot()
  snapshot()
  assert.equal(events.length,1)
  assert.equal(events[0].output,'completed')
})

test('native shell, patch and tool failure projections are bounded and mask sensitive results',()=>{
  const events = []
  const report = createToolReporter(cwd, frame=>events.push(frame))
  const failed = row('latexmk main.tex','报错\n'.repeat(5000))
  failed.body.state = 'failed'
  report(failed)
  assert.equal(events[0].state,'error')
  assert.ok(events[0].output.length<=3072 && events[0].output.endsWith('…（已截断）'))
  const patch = {itemId:'patch',turnScope,body:{kind:'diff',path:join(cwd,'paper.tex'),
    patch:{head:'@@ -1 +1 @@\n-old\n+new',truncated:true}}}
  report(patch)
  assert.equal(events[1].name,'Diff')
  assert.equal(events[1].input,'./paper.tex')
  assert.equal(events[1].output,'@@ -1 +1 @@\n-old\n+new…（已截断）')
  const other = row('Get-Content paper.tex','other private data','foreign')
  other.body.input.cwd = join(cwd,'..')
  report(other)
  assert.equal(events[2].input,undefined)
  assert.equal(events[2].output,undefined)
  for (const text of ['Authorization: Bearer token','sk-not-real','API_KEY=dummy','orca://pair?code=private',
    'password=abc','<reasoning>private','-----BEGIN PRIVATE KEY-----\nprivate']) {
    report(row('Get-Content main.log',text,text))
    assert.equal(events.at(-1).output,'（已隐藏）')
    assert.ok(!JSON.stringify(events.at(-1)).includes(text))
  }
  for (const command of ['Get-Content ../private.txt','cat .env','cat /private/file',
    'Get-Content C:\\Other\\project.tex','Get-Content \\\\other\\documents\\paper.tex']) {
    report(row(command,'private data',command))
    assert.equal(events.at(-1).input,'（已隐藏）')
    assert.equal(events.at(-1).output,undefined)
  }
})

test('PowerShell wrapper and external package locations retain useful LaTeX diagnostics',()=>{
  const events = []
  const report = createToolReporter(cwd, frame=>events.push(frame))
  report(row('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -Command "latexmk main.tex"',
    'C:\\texlive\\other\\file.cls\n! LaTeX Error: Missing \\begin{document}.\nline 3'))
  assert.equal(events[0].input,'powershell.exe -Command "latexmk main.tex"')
  assert.equal(events[0].output,'（已隐藏）\n! LaTeX Error: Missing \\begin{document}.\nline 3')
})
