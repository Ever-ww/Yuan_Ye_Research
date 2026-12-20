import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { WriterControl } from '../../backend/src/write/orca-steer.cjs'
import { submit } from '../../backend/src/orca/bot.cjs'
import { writer } from '../../backend/src/write/orca-writer.cjs'
import { projectHandlers } from './orca-workspace.cjs'

const bot = { id: 'local-writer', hostId: 'local', agent: 'codex', name: '小编', launch: {model:'demo'} }
const job = { op:'write', botId:bot.id, agent:bot.agent, model:'demo', name:bot.name,
  paperChat:null, instruction:'只写作', text:'修改摘要', cwd:process.cwd() }

function fixture(steering = 'inject') {
  const signal = new AbortController()
  const frames = [], records = [], sends = [], stops = [], waits = [], entries = []
  const ready = Promise.withResolvers(), finished = Promise.withResolvers()
  const page = { sessionId:'project', epoch:'epoch', fence:2, items:[], submissions:[],
    latestTurn:{itemId:'item',turn:{turnId:'turn',state:'running',userItemId:'orca:m0'}} }
  const options = {steering, current:{model:'demo'}}
  const wait = requestId => ({status:'done', turn:'shared', outcome:'success', orcaSessionId:'project',requestId})
  const handlers = {
    'bots.list': () => ({botsEnabled:true,bots:[bot]}),
    'preflight.installedAgents': () => ({agents:['codex']}),
    'settings.getAgentLaunch': () => ({settings:{}}),
    'bots.agentChoices': () => ({newChatAgents:[{agent:'codex'}]}),
    ...projectHandlers('project'),
    'agentSession.options': () => options,
    'agentSession.history': () => ({page}),
    'agentSession.cancel': data => stops.push(data),
    'agent.read': () => ({orcaSessionId:'project',entries,agent:bot.agent}),
    'agent.wait': ({requestId}) => {
      waits.push(requestId)
      return requestId === 'r0' ? finished.promise : wait(requestId)
    },
    'agent.send': data => {
      const i = sends.length
      sends.push(data)
      const operationId = 'm'+i, fingerprint = 'f'+i
      page.submissions.push({clientMessageId:operationId,payloadFingerprint:fingerprint,
        dispatchState:'accepted',answeredInTurn:{via:i?'steer':'start',turnItemId:'item'}})
      message('user',data.text,'orca:'+operationId)
      return {status:'accepted',receipt:{orcaSessionId:'project',requestId:'r'+i,
        chat:{operationId,fingerprint,sessionId:'project',epoch:'epoch',fence:2}}}
    },
  }
  function message(role,text,itemId) {
    page.items.push({sequence:page.items.length,itemId,turnScope:{kind:'turn',turnItemId:'item'},
      body:{kind:'message',role,blocks:[{type:'text',text}]}})
    entries.push({kind:'message',role,text})
  }
  function complete(outcome = 'success') {
    Object.assign(page.latestTurn.turn,{state:'completed',outcome})
    if (outcome === 'success') message('assistant','已按要求修改','answer')
    finished.resolve({...wait('r0'),outcome})
  }
  const transport = {call:async (method,params)=>handlers[method](params),
    launchProject: (target,launch)=>transport.call('agent.launch',{...launch,target,presentation:'background'}),
    optionEnvelope:(sessionId,fence,fields,method)=>({sessionId,fence,fields,method})}
  const record = chat => records.push(chat)
  const control = new WriterControl(transport,signal.signal,frame => {
    frames.push(frame)
    if ('ready' in frame) ready.resolve(frame.ready)
  },record)
  const run = (extra={}) => writer(transport,{...job,...extra},undefined,record,signal.signal,control)
  async function append(instruction) {
    control.command({id:frames.length,instruction})
    await control.inflight
    return frames.at(-1).status
  }
  return {handlers, transport, frames, records, sends, stops, waits, entries, page, ready:ready.promise,
    control, signal, run, append, message, complete}
}

test('a verified local Steer keeps approval ownership, but a new unmatched addition invalidates the click',async()=>{
  for (const forged of [true,false]) {
    const f = fixture()
    const task = f.run({prompts:true})
    assert.ok(await f.ready)
    assert.equal(await f.append('再编译一次'),'accepted')
    f.page.latestTurn.turn.steered = true
    f.page.actionablePromptIds = ['card']
    f.page.items.push({itemId:'card',revision:1,sequence:f.page.items.length,turnScope:{kind:'turn',turnItemId:'item'},
      body:{kind:'approval',title:'编译',detail:'latexmk paper.tex',resolution:{state:'pending'},
        options:[{id:'yes',label:'本次允许',intent:'allow_once'}]}})
    await f.control.blocked('permission')
    const card = f.frames.at(-1).prompt
    assert.equal(card.kind,'approval')
    if (forged) f.page.submissions[1].payloadFingerprint='foreign'
    let attempts = 0
    f.handlers['agentSession.respondToApproval'] = () => {
      attempts++
      return {ok:true,value:{itemId:'card',revision:2,resolution:{state:'resolved',selectedOptionId:'yes'}}}
    }
    f.control.command({id:42,promptId:card.id,optionId:'o1'})
    await f.control.promptInflight
    assert.equal(f.frames.find(frame=>frame.id===42).status,forged?'inactive':'accepted')
    assert.equal(attempts,forged?0:1)
    f.page.submissions[1].payloadFingerprint='f1'
    f.page.actionablePromptIds=[]
    f.page.items.at(-1).body.resolution.state='resolved'
    f.complete()
    assert.equal((await task).text,'已按要求修改')
  }
})

test('Steer verifies each receipt, records the last real pair and continues the project chat', async () => {
  const f = fixture()
  const response = f.run()
  assert.ok(await f.ready)
  f.message('assistant','进度','progress')
  assert.equal(await f.append('更简短'),'accepted')
  assert.equal(await f.append('保留公式'),'accepted')
  const pending = f.records.at(-1)
  assert.match(pending.requestId,/^steer:3:r0$/)
  assert.doesNotMatch(JSON.stringify(pending),/保留公式/)
  f.complete()
  const result = await response
  assert.equal(result.text,'已按要求修改')
  assert.deepEqual(f.waits,['r0','r1','r2'])
  assert.deepEqual(f.sends.slice(1),['更简短','保留公式'].map(text =>
    ({id:'project',now:true,text:'补充要求：'+text})))
  assert.equal(await f.append('结束后'),'inactive')
  for (const paperChat of [result.paperChat,pending]) {
    const resume = fixture()
    resume.entries.push(...f.entries)
    resume.complete('cancellation')
    resume.handlers['agent.wait'] = ({requestId})=>({status:'done',turn:requestId==='old'?'own':'shared',
      outcome:'success',requestId,orcaSessionId:'project'})
    resume.handlers['agent.send'] = ({text})=>{
      resume.entries.push({kind:'message',role:'user',text},{kind:'message',role:'assistant',text:'继续'})
      return {status:'accepted',receipt:{orcaSessionId:'project',requestId:'old'}}
    }
    const reply = await writer(resume.transport,{...job,paperChat,text:'检查引用'},undefined,()=>{})
    assert.equal(reply.text,'继续')
  }
})

test('Steer waits for in-flight confirmation even when the original wait completes first', async () => {
  const f = fixture()
  const response = f.run()
  await f.ready
  const release = Promise.withResolvers(), dispatched = Promise.withResolvers()
  const send = f.handlers['agent.send']
  f.handlers['agent.send'] = async data => {
    const sent = send(data)
    dispatched.resolve()
    await release.promise
    return sent
  }
  const ack = f.append('缩短')
  await dispatched.promise
  f.complete()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(f.control.ready,false)
  release.resolve()
  assert.equal(await ack,'accepted')
  assert.equal((await response).text,'已按要求修改')
})

test('a writer without a browser turn ID still reports dispatch but cannot steer', async () => {
  const f = fixture()
  f.control.steerable = false
  const wait = f.handlers['agent.wait']
  f.handlers['agent.wait'] = async params => ({...await wait(params),turn:'own'})
  const response = f.run()
  assert.equal(await f.ready,false)
  assert.deepEqual(f.frames,[{dispatching:true},{ready:false}])
  assert.equal(await f.append('不能追加'),'inactive')
  f.complete()
  assert.equal((await response).text,'已按要求修改')
  assert.equal(f.sends.length,1)
})

test('a lost steer wait rechecks that receipt, and read-only recovery requires the exact verified group', async () => {
  const f = fixture()
  const wait = f.handlers['agent.wait']
  let lost = false
  f.handlers['agent.wait'] = params => {
    if (params.requestId === 'r1' && !lost) { lost = true; throw Error('lost wait') }
    return wait(params)
  }
  const original = f.run()
  await f.ready
  assert.equal(await f.append('保留公式'),'accepted')
  assert.equal(await f.append('检查引用\n不要删除'),'accepted')
  const paperChat = f.records.at(-1)
  f.complete()
  const result = await original
  assert.equal(lost,true)
  assert.equal(result.text,'已按要求修改')
  f.handlers['bots.chats'] = () => ({chats:[{id:'project',home:false}]})
  const recover = () => writer(f.transport,{op:'recover',botId:bot.id,paperChat})
  assert.deepEqual(await recover(),{...result,additions:['保留公式','检查引用\n不要删除']})
  f.entries[1].text = '其他人的要求'
  await assert.rejects(recover(),/steer/)
  assert.equal(f.sends.length,3)
})

test('Steer only accepts inject on a proven active turn and never silently queues or retries', async () => {
  for (const reason of ['queue','epoch','stale','other','stopped']) {
    const f = fixture(reason==='queue'?'queue':'inject')
    const response = f.run()
    assert.equal(await f.ready,reason!=='queue')
    if (reason==='epoch') f.page.epoch = 'changed'
    if (reason==='stale') f.page.latestTurn.turn.state = 'completed'
    if (reason==='other') f.page.submissions.push({clientMessageId:'other',answeredInTurn:{turnItemId:'item'}})
    if (reason==='stopped') f.signal.abort()
    const failed = assert.rejects(response,/turn|pending/)
    const ack = f.append('不得发送')
    f.complete()
    assert.equal(await ack,'inactive')
    assert.equal(f.sends.length,1)
    await failed
  }
})

test('No unconfirmed shared turn, changed prompt, or unrelated answer can commit', async () => {
  for (const reason of ['foreign','edited','wrong-turn','fingerprint','answer','wait']) {
    const f = fixture()
    const response = f.run()
    await f.ready
    assert.equal(await f.append('校对'),'accepted')
    if (reason==='foreign') f.page.submissions.push({clientMessageId:'other',answeredInTurn:{turnItemId:'item'}})
    if (reason==='edited') f.entries.at(-1).text = 'tampered'
    if (reason==='wrong-turn') f.page.submissions.at(-1).answeredInTurn.turnItemId = 'different'
    if (reason==='fingerprint') f.page.submissions.at(-1).payloadFingerprint = 'different'
    if (reason==='wait') f.handlers['agent.wait'] = () => ({status:'unproven'})
    f.complete()
    if (reason==='answer') f.entries.at(-1).text = 'different'
    await assert.rejects(response,/steer|reply/)
    assert.equal(f.sends.length,2)
  }
})

test('An ambiguous delivery is never acknowledged, retried or applied as an independent reply', async () => {
  const f = fixture()
  const response = f.run()
  await f.ready
  let attempted = 0
  f.handlers['agent.send'] = () => { attempted++; throw Error('lost') }
  assert.equal(await f.append('未确认'),'unknown')
  assert.equal(await f.append('再次尝试'),'inactive')
  f.complete()
  await assert.rejects(response,/steer/)
  assert.equal(attempted,1)
})

test('Stop after a steer only interrupts the same proven turn', async () => {
  for (const external of [true,false]) {
    const f = fixture()
    const response = f.run()
    await f.ready
    assert.equal(await f.append('校对'),'accepted')
    if (external) f.page.submissions.push({clientMessageId:'other',answeredInTurn:{turnItemId:'item'}})
    f.signal.abort()
    await assert.rejects(response,/pending/)
    assert.deepEqual(f.stops.map(s=>s.turnId),external?[]:['turn'])
  }
})

test('Stop during admission waits for the scoped cancellation even if the receipt wait already ended', async () => {
  const f = fixture()
  const send = f.handlers['agent.send']
  const cancel = f.handlers['agentSession.cancel']
  f.handlers['agent.send'] = data => {
    const result = send(data)
    f.signal.abort()
    return result
  }
  f.handlers['agentSession.cancel'] = async params => {
    await new Promise(resolve=>setImmediate(resolve))
    cancel(params)
  }
  await assert.rejects(f.run(),/pending/)
  assert.equal(f.stops.length,1)
  assert.equal(f.stops[0].turnId,'turn')
  assert.equal(f.sends.length,1)
})

test('Normal shared receipt guards still apply to Read and Write without explicit steer', async () => {
  const f = fixture()
  f.handlers['agent.wait'] = ({requestId}) =>
    ({status:'done',turn:'shared',outcome:'success',requestId,orcaSessionId:'project'})
  const response = submit(f.transport,'project',job,{checkpoint:()=>{}})
  await assert.rejects(response,/turn/)
})

test('The actual writer subprocess accepts one private control line while agent.wait is pending',
  {timeout:15000}, async t => {
    // Use a temporary in-memory conversation behind the production CLI loader.
    const root = await mkdtemp(join(tmpdir(),'yy-writer-pipe-'))
    t.after(()=>rm(root,{force:true,recursive:true}))
    const runtime = join(root,'app.asar.unpacked','out','cli','runtime')
    await mkdir(runtime,{recursive:true})
    const agents = join(runtime,'..','agents')
    await mkdir(agents,{recursive:true})
    await writeFile(join(agents,'agent-launch-request.js'),
      "exports.callAgentLaunch = (client, launch, request) => client.call('agent.launch', {...request,...launch})")
    await writeFile(join(runtime,'client.js'),[
      "const {WriterControl} = require("+JSON.stringify(join(process.cwd(),'backend/src/write/orca-steer.cjs'))+")",
      'const bot = '+JSON.stringify(bot),
      projectHandlers.toString(),
      fixture.toString(),
      'exports.RuntimeClient = class {',
      '  async call(method, params) {',
      '    this.f ??= fixture()',
      '    const result = await this.f.transport.call(method, params)',
      "    if (method==='agent.send' && params.now) this.f.complete()",
      '    return {ok:true, result}',
      '  }',
      '}',
    ].join('\n'))
    const proc = spawn(process.execPath,['backend/src/write/orca-writer.cjs'],{windowsHide:true})
    const exit = new Promise(resolve=>proc.once('exit',resolve))
    t.after(()=>{if(proc.exitCode===null)proc.kill()})
    proc.stdin.write(JSON.stringify({...job,launcher:join(root,'bin','orca.exe'),steerable:true})+'\n')
    const frames = []
    for await (const line of createInterface({input:proc.stdout})) {
      const frame = JSON.parse(line)
      frames.push(frame)
      if (frame.control?.ready) proc.stdin.write(JSON.stringify({id:1,instruction:'保持公式\n保留参考文献'})+'\n')
    }
    assert.equal(await exit,0)
    assert.deepEqual(frames.flatMap(f=>f.control||[]),[{dispatching:true},{ready:true},{id:1,status:'accepted'}])
    assert.equal(frames.at(-1).text,'已按要求修改')
    assert.match(frames.at(-1).paperChat.lastTurn,/^[a-f0-9]{64}$/)
  })
