import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writer } from '../../backend/src/write/orca-writer.cjs'
import { TurnControl } from '../../backend/src/orca/orca-steer.cjs'
import { createLiveText } from '../../backend/src/orca/orca-live-text.cjs'
import { projectHandlers } from './orca-workspace.cjs'
import { historyFaults, shortenFirstTool } from '../integration/shortened-tool.mjs'

const bot = { id: 'writer', name: '小编', agent: 'codex', hostId: 'local', launch: { model: 'chosen' } }
const second = { id: 'second', name: 'Helper', agent: 'codex', hostId: 'local' }
const body = { op: 'write', paperChat: null, name: bot.name, agent: bot.agent, botId: bot.id,
  model: 'chosen', instruction: '按选段修改', text: 'project A', cwd:process.cwd() }

function fixture(bots = [bot]) {
  const calls = []
  const entries = []
  const receipt = { requestId: 'request', orcaSessionId: 'branch' }
  const handlers = {
    'bots.list': () => ({ botsEnabled: true, bots }),
    'preflight.installedAgents': () => ({ agents: ['codex'] }),
    'settings.getAgentLaunch': () => ({ settings: { agentChoices: { defaults: { codex: { model: 'base' } } } } }),
    'bots.agentChoices': () => ({ newChatAgents: [{ agent: 'codex' }] }),
    ...projectHandlers(receipt.orcaSessionId),
    'agentSession.options': () => ({ current: { model: 'chosen' } }),
    'agent.send': ({ text }) => {
      entries.push({ kind: 'message', role: 'user', text }, { kind: 'message', role: 'assistant', text: '修改摘要' })
      return { status: 'accepted', receipt }
    },
    'agent.wait': () => ({ ...receipt, status: 'done', outcome: 'success' }),
    'agent.read': () => ({ entries, agent:bot.agent }),
  }
  const transport = {
    calls, handlers,
    launchProject: (target,launch) => transport.call('agent.launch',{...launch,target,presentation:'background'}),
    async call(method, params) {
      calls.push([method, params])
      return handlers[method](params)
    },
  }
  return transport
}

test('Write only offers the unique, enabled local 小编 without pairing', async () => {
  const client = fixture([bot, second, { ...second, name: '' }, { ...bot, hostId: 'remote' }])
  const { bots } = await writer(client, { op: 'list' })
  assert.deepEqual(bots, [
    { id: 'writer', name: '小编', agent: 'codex', model: 'chosen' },
  ])
  assert.equal(client.calls.length, 4)
})

test('Write distinguishes confirmed absence from disabled, paused, duplicate, unavailable and malformed catalogs', async () => {
  for (const [reason, bots, botsEnabled = true] of [
    ['missing', [second, { ...bot, hostId: 'remote' }]],
    ['disabled', [], false], ['disabled', [bot], false],
    ['paused', [{ ...bot, paused: true }]], ['paused', [{ ...bot, disabled: true }]],
    ['paused', [{ ...bot, enabled: false }]], ['unavailable', [{ ...bot, agent: 'absent' }]],
    ['ambiguous', [bot, { ...bot, id: 'another', paused: true }]],
  ]) {
    const client = fixture()
    client.handlers['bots.list'] = () => ({ botsEnabled, bots })
    assert.deepEqual(await writer(client, { op: 'list' }), { bots: [], agents: [], reason })
    if (reason !== 'unavailable') assert.deepEqual(client.calls.map(([key]) => key), ['bots.list'])
    await assert.rejects(writer(client, body), /changed/)
    assert.ok(!client.calls.some(([key]) => key === 'agent.launch' || key === 'agent.send'))
  }
  for (const broken of [{bots: []}, {botsEnabled:true}, {botsEnabled:true, bots:[null]},
    {botsEnabled:true, bots:[{}]}, {botsEnabled:true, bots:[{name:'小编'}]}]) {
    const client = fixture()
    client.handlers['bots.list'] = () => broken
    await assert.rejects(writer(client, {op:'list'}), /protocol/)
  }
})

function configurable() {
  const client = fixture()
  let agent = 'codex'
  const current = { model: 'chosen', effort: 'high' }
  const agents = ['codex','copilot']
  client.handlers['bots.agentChoices'] = () => ({newChatAgents:agents.map(agent => ({agent}))})
  client.handlers['preflight.installedAgents'] = () => ({agents})
  const launch = client.handlers['agent.launch']
  client.handlers['agent.launch'] = params => {
    agent = params.agent || agent
    return launch(params)
  }
  const read = client.handlers['agent.read']
  client.handlers['agent.read'] = () => ({...read(),agent})
  client.handlers['agentSession.options'] = () => ({current})
  client.handlers['agentSession.history'] = () => ({page:{sessionId:'branch',fence:7}})
  client.handlers['agentSession.setOption'] = ({key,value}) => {
    current[key] = value
    return {ok:true,value:{options:{...current}}}
  }
  client.optionEnvelope = (sessionId, fence) => ({sessionId,expectedRuntimeFence:fence})
  client.creationOptions = async () => ({agents:agents.map(id => ({
    id, models:['chosen','fast'].map(model=>({id:model,label:model,efforts:[{id:'low',label:'Low'}]})),
  }))})
  return client
}

test('the obsolete chat resolution request is rejected before contacting Orca', async () => {
  const client = fixture()
  await assert.rejects(writer(client,{op:'resolve',botId:bot.id,ids:['project']}),/protocol/)
  assert.deepEqual(client.calls,[])
})

test('registers only the local manuscript folder and starts a named structured chat without a prompt or permissions', async () => {
  const client = fixture()
  const {handlers, calls} = client
  const known = handlers['repo.list']
  handlers['repo.list'] = () => ({repos:[]})
  handlers['repo.add'] = () => ({repo:known().repos[0]})
  const input = {...body,projectName:'研究',title:'小编 · 修复引用',permissionMode:'auto'}
  const result = await writer(client,input,undefined,()=>{})
  const params = method => calls.filter(([m])=>m===method).map(([,p])=>p)
  assert.deepEqual(params('repo.add'),[{path:body.cwd,kind:'folder',displayName:'YY · 研究'}])
  assert.deepEqual(params('agent.launch'),[{
    target:{kind:'existing',worktree:'id:folder::'+body.cwd},agent:'codex',surface:'chat',
    presentation:'background',sessionOptions:{model:'chosen'},
  }])
  assert.deepEqual(params('agentSession.rename'),[{sessionId:'branch',name:input.title,expectedNameSource:null}])
  handlers['repo.list'] = known
  await writer(client,{...input,paperChat:result.paperChat,text:'继续'},undefined,()=>{})
  assert.deepEqual(params('session.tabs.list'),[{worktree:'id:folder::'+body.cwd}])
  assert.equal(params('agent.launch').length,1)
  assert.equal(params('agentSession.rename').length,1)
  assert.equal(params('repo.add').length,1)
  assert.equal(params('agent.send').length,2)
  assert.ok(!calls.some(([method])=>['bots.session.start','bots.update','agentSession.respondToApproval'].includes(method)))
})

test('workspace conflicts, terminal fallback, unsupported hosts and stale tabs stop before manuscript delivery', async () => {
  for (const mutate of [
    (_,input) => { delete input.cwd },
    (_,input) => { input.cwd = '../outside' },
    h => { h['status.get'] = () => ({capabilities:[]}) },
    h => { h['repo.list'] = () => ({repos:[{id:'folder',kind:'folder',path:body.cwd,executionHostId:'ssh:elsewhere'}]}) },
    h => { h['repo.list'] = () => ({repos:[{id:'folder',kind:'folder',path:body.cwd,hiddenAt:1}]}) },
    h => { h['worktree.show'] = () => ({worktree:{hostId:'local',path:body.cwd,id:'other::'+body.cwd}}) },
    h => { h['agent.launch'] = () => ({worktreeId:'folder::'+body.cwd,outcome:{kind:'terminal'}}) },
    h => { h['agent.launch'] = () => ({worktreeId:'another',outcome:{kind:'structured',sessionId:'branch'}}) },
    (h,input) => {
      input.paperChat = {id:'branch'}
      h['session.tabs.list'] = () => ({worktree:'folder::'+body.cwd,tabs:[{type:'agent-session',sessionId:'another'}]})
    },
  ]) {
    const {handlers,calls,call,launchProject} = fixture()
    const input = {...body}
    mutate(handlers,input)
    await assert.rejects(writer({call,launchProject},input,undefined,()=>{}),/workspace/)
    assert.ok(!calls.some(([m])=>m==='agent.send'||m==='agentSession.send'||m==='agentSession.rename'))
  }
})

test('only Write streams scoped progress and text across tool calls, then commits the verified final answer', async () => {
  const client = fixture()
  const chat = {sessionId:'branch',operationId:'op',epoch:'e',fingerprint:'f'}
  const receipt = {orcaSessionId:'branch',requestId:'request',chat}
  const turnScope = {kind:'turn',turnItemId:'T'}
  const row = (itemId,sequence,role,text) => ({itemId,sequence,turnScope,
    body:{kind:'message',role,blocks:[{type:'text',text}]}})
  const pending = Promise.withResolvers()
  let prompt
  client.handlers['agent.send'] = ({text}) => {
    prompt = text
    return {status:'accepted',receipt}
  }
  client.handlers['agent.wait'] = () => pending.promise
  client.handlers['agent.read'] = () => ({agent:bot.agent,entries:prompt?[
    {kind:'message',role:'user',text:prompt},{kind:'message',role:'assistant',text:'检查'},
    {kind:'tool',name:'shell'},{kind:'approval',pending:false},{kind:'tool',name:'edit'},
    {kind:'message',role:'assistant',text:'已修复'},
  ]:[]})
  const readPreview = [], writePreview = [], activity = []
  const tool = {itemId:'native-command-id',sequence:3,turnScope,
    body:{kind:'tool-call',name:'shell',state:'running',input:{cwd:body.cwd,command:'latexmk main.tex'}}}
  client.subscribe = async (_,sessionId,accept,signal) => {
    const read = createLiveText(receipt,prompt,delta=>readPreview.push(delta),false,()=>assert.fail('Read must not preview tools'))
    const send = frame => { read(frame); accept(frame) }
    send({type:'snapshot',sessionId,page:{sessionId,epoch:'e',
      submissions:[{clientMessageId:'op',payloadFingerprint:'f',dispatchState:'accepted'}],
      latestTurn:{itemId:'T',turn:{state:'running',userItemId:'orca:op'}},
      items:[row('orca:op',1,'user',prompt),row('progress',2,'assistant','检查'),
        {itemId:'tool',sequence:3,body:{kind:'tool-call',text:'私有参数'}},
        tool, {...tool,itemId:'foreign',turnScope:{kind:'turn',turnItemId:'elsewhere'}},
        {...tool,itemId:'child',agentId:'other'}, {...tool,itemId:'unscoped',turnScope:undefined},
        {...tool,itemId:'background',producerKind:'background'},
        {...row('subagent',4,'assistant','后台'),agentId:'worker'},
        row('thought',5,'reasoning','思考'),row('answer',6,'assistant','已')]}})
    send({type:'batch',sessionId,batch:{cursor:{epoch:'e'},items:[
      {...tool,body:{...tool.body,state:'completed',output:{head:'Output written on main.pdf'}}},
      {...row('answer',6,'assistant',''),textAppend:{from:1,text:'修复'}},
    ]}})
    send({type:'batch',sessionId,batch:{cursor:{epoch:'e'},items:[]}})
    pending.resolve({...receipt,status:'done',outcome:'success',turn:'own'})
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
  }
  const result = await writer(client,{...body,live:{}},delta=>writePreview.push(delta),()=>{},
    undefined, undefined, frame=>activity.push(frame))
  assert.equal(writePreview.join(''),'检查\n\n已修复')
  assert.deepEqual(readPreview,[])
  const id = digest(tool.itemId).slice(0,24)
  assert.deepEqual(activity,[
    {id,name:'shell',state:'running',input:'latexmk main.tex'},
    {id,name:'shell',state:'done',input:'latexmk main.tex',output:'Output written on main.pdf'},
  ])
  assert.equal(result.text,'已修复')
})

test('ordinary Write sends no provisional assistant text or tool events during long jobs', async()=>{
  const client = fixture()
  const previews = []
  const wait = client.handlers['agent.wait']
  client.handlers['agent.wait'] = async () => {
    await new Promise(resolve=>setTimeout(resolve,260))
    return wait()
  }
  const result = await writer(client,body,text=>previews.push(text),()=>{},undefined,undefined,
    tool=>previews.push(tool))
  assert.equal(result.text,'修改摘要')
  assert.deepEqual(previews,[])
  assert.ok(!client.calls.some(([m,p])=>m==='agent.read'&&p.limit===12))
})

test('Harness, model and effort are project selections, including later turns on the same branch', async () => {
  const client = configurable()
  const selection = {agent:'copilot',model:'fast',effort:'low'}
  const first = await writer(client,{...body,selection},undefined,()=>{})
  await writer(client,{...body,selection:{agent:'copilot',model:'chosen'},text:'next',paperChat:first.paperChat},undefined,()=>{})
  assert.deepEqual(client.calls.filter(([key]) => key === 'agent.launch').map(([,p])=>p.agent), ['copilot'])
  assert.deepEqual(client.calls.filter(([key]) => key === 'agentSession.setOption')
    .map(([,p])=>[p.envelope.sessionId,p.key,p.value]), [
    ['branch','model','fast'],['branch','effort','low'],['branch','model','chosen'],
  ])
  assert.equal(client.calls.filter(([key]) => key === 'agent.send').length, 2)
  assert.ok(!client.calls.some(([key]) => key === 'bots.update'))
})

test('Write never silently falls back on invalid choices, rejected changes or reserved empty chats', async () => {
  for (const selection of [{agent:'missing'}, {agent:'codex',model:'missing'}, {agent:'codex',model:'chosen',effort:'absent'}]) {
    const client = configurable()
    await assert.rejects(writer(client,{...body,selection}), /selection/)
    assert.ok(!client.calls.some(([key])=>key === 'agent.launch'))
  }
  const client = configurable()
  const input = {...body,selection:{agent:'codex',model:'fast'}}
  await assert.rejects(writer(client,{...input,reserved:['branch']}),/reserved/)
  client.handlers['agentSession.setOption'] = () => ({ok:false})
  await assert.rejects(writer(client,input,undefined,()=>{}),/selection/)
  assert.ok(!client.calls.some(([key])=>key === 'agent.send'))
})

test('Write refuses changed recipients or ambiguous IDs before creating a session or sending a request', async () => {
  const catalog = ['bots.list', 'preflight.installedAgents', 'settings.getAgentLaunch', 'bots.agentChoices']
  for (const [list, reads] of [[[second], ['bots.list']], [[{ ...bot, name: 'Renamed' }], ['bots.list']],
    [[bot, bot], ['bots.list']], [[{ ...bot, launch: {} }], catalog]]) {
    const client = fixture(list)
    await assert.rejects(writer(client, body), /changed/)
    assert.deepEqual(client.calls.map(([key]) => key), reads)
  }
})

test('Write continues one verified branch and checks the previous receipt before a follow-up', async () => {
  const client = fixture()
  const receipts = []
  const first = await writer(client, body, undefined, item => receipts.push(item))
  assert.equal(first.text, '修改摘要')
  assert.equal(receipts[0].id, 'branch')
  assert.equal(receipts[1].requestId, 'request')
  assert.equal(first.paperChat.lastTurn.length, 64)
  const follow = { ...body, text: 'follow-up', paperChat: first.paperChat }
  await writer(client, follow, undefined, item => receipts.push(item))
  await assert.rejects(writer(client, follow), /context/)
  assert.deepEqual(client.calls.filter(([m]) => m === 'agent.launch').map(([,p])=>p.agent), ['codex'])
  assert.deepEqual(client.calls.filter(([m]) => m === 'agent.send').map(([, p]) => p.text),
    ['按选段修改\n\nproject A', '按选段修改\n\nfollow-up'])
})

test('expiring observation windows retain Stop and wait for the same receipt, never resend or reopen', async () => {
  const client = fixture()
  const wait = client.handlers['agent.wait']
  const controller = new AbortController()
  const blocked = []
  let windows = 0
  client.handlers['agent.wait'] = ({requestId}) => ++windows > 12 ? wait() : ({ status:'timed_out',
    stage:'turn_running', blockedOn:windows < 12 ? 'permission' : 'question', requestId, orcaSessionId:'branch' })
  const control = new TurnControl(client,controller.signal,
    frame=>{if ('blockedOn' in frame) blocked.push(frame.blockedOn)},()=>{})
  const result = await writer(client, body, undefined, () => {},controller.signal,control)
  assert.equal(result.text,'修改摘要')
  assert.deepEqual(blocked,['permission','question',''])
  const waits = client.calls.filter(([m])=>m==='agent.wait')
  assert.ok(waits.length > 1 && waits.every(([,p])=>p.requestId==='request' && p.timeoutMs<=18000))
  controller.abort()
  await assert.rejects(writer(client, body, undefined, () => {}, controller.signal), { name: 'AbortError' })
  assert.equal(client.calls.filter(([m]) => m === 'agent.send').length, 1)
  assert.equal(client.calls.filter(([m]) => m === 'agent.launch').length, 1)
})

test('accepted write recovers lost waits and final reads without replaying any mutation', async () => {
  const client = fixture()
  const read = client.handlers['agent.read']
  const records = []
  let waits = 0, lost = false
  client.handlers['agent.wait'] = ({requestId}) => {
    assert.equal(requestId,'request')
    if (++waits === 1) return {status:'timed_out',stage:'submitted',requestId}
    if (waits === 2) throw Error('lost RPC response')
    return {status:'done',turn:'own',outcome:'success',requestId,orcaSessionId:'branch'}
  }
  client.handlers['agent.read'] = () => {
    if (waits === 3 && !lost) { lost = true; throw Error('lost final read') }
    return read()
  }
  const result = await writer(client,body,undefined,value=>records.push(value))
  assert.equal(result.text,'修改摘要')
  assert.equal(waits,3)
  assert.equal(lost,true)
  assert.equal(records.at(-1).requestId,'request')
  assert.deepEqual(client.calls.filter(([m])=>m==='agent.send'||m==='agent.launch').map(([m])=>m),
    ['agent.launch','agent.send'])
})

const digest = text => createHash('sha256').update(text).digest('hex')
function recovery() {
  const client = fixture()
  const prompt = '仅供核验\n\n'+JSON.stringify({项目目录:'private',用户需求:'修改摘要'})
  const receipt = {requestId:'original',orcaSessionId:'branch'}
  const chat = {id:'branch',requestId:receipt.requestId,promptHash:digest(prompt)}
  const page = {orcaSessionId:'branch',state:'done',entries:[
    {kind:'message',role:'user',text:prompt},{kind:'message',role:'assistant',text:'已完成'},
  ]}
  const done = {...receipt,status:'done',turn:'own',outcome:'success'}
  client.handlers['agent.read'] = () => page
  client.handlers['agent.wait'] = () => done
  const recover = fields => writer(client,{op:'recover',botId:bot.id,paperChat:chat,cwd:body.cwd,...fields})
  return {client,chat,page,done,recover,prompt}
}

const recoveryReads = new Set(['bots.list','repo.list','worktree.show','session.tabs.list','agent.wait','agent.read'])

test('recover a native project turn using an existing local tab only, never registering or opening a workspace',async()=>{
  const {client,recover} = recovery()
  assert.equal((await recover()).text,'已完成')
  assert.ok(client.calls.every(([m])=>recoveryReads.has(m)))
})

test('recovery refuses missing, foreign and Bot-owned workspaces before reading any turn',async()=>{
  const {client,recover} = recovery()
  await assert.rejects(recover({cwd:undefined}),/workspace/)
  client.handlers['session.tabs.list'] = projectHandlers('unrelated')['session.tabs.list']
  await assert.rejects(recover(),/workspace/)
  const project = projectHandlers('branch')
  client.handlers['session.tabs.list'] = project['session.tabs.list']
  client.handlers['worktree.show'] = () => ({...project['worktree.show'](),botOwned:true})
  await assert.rejects(recover(),/workspace/)
  client.handlers['repo.list'] = () => ({repos:[]})
  await assert.rejects(recover(),/workspace/)
  assert.ok(client.calls.every(([m])=>['bots.list','repo.list','worktree.show','session.tabs.list'].includes(m)))
})

// The native read projection reports limited=true if even a single
// intermediate tool returned a shortened payload. The assistant can be whole.
function compilation() {
  const fixture = recovery()
  const {client,page,prompt} = fixture
  const turnScope = {kind:'turn',turnItemId:'t'}
  const message = (itemId,role,text) => ({itemId,turnScope,
    body:{kind:'message',role,blocks:[{type:'text',text}]}})
  const command = {itemId:'command',turnScope,shortened:true,body:{kind:'tool-call',state:'completed'}}
  Object.assign(page,{kind:'chat',source:'chat',limited:true})
  page.entries.splice(1,0,{kind:'message',role:'assistant',text:'开始编译'},
    {kind:'tool',name:'shell',state:'completed',shortened:true})
  const journal = {sessionId:'branch',epoch:'e',fence:1,hasOlder:false,submissions:[],
    latestTurn:{itemId:'t',turn:{state:'completed',outcome:'success',userItemId:'u'}},
    items:[message('u','user',prompt),message('progress','assistant','开始编译'),command,
      message('final','assistant','已完成')]}
  client.handlers['agentSession.history'] = () => ({ok:true,page:journal})
  return {...fixture,journal,command}
}

test('a shortened tool does not invalidate the complete first answer on send or recovery',async()=>{
  const {client,page,prompt,recover} = compilation()
  const [instruction,text] = prompt.split('\n\n')
  const result = await recover()
  assert.equal(result.text,'已完成')
  let sent = false
  client.handlers['agent.read'] = () => sent ? page : {agent:bot.agent,entries:[]}
  client.handlers['agent.send'] = ({text}) => {
    assert.equal(text,prompt)
    sent = true
    return {status:'accepted',receipt:{orcaSessionId:'branch',requestId:'original'}}
  }
  const direct = await writer(client,{...body,instruction,text},undefined,()=>{})
  assert.equal(direct.text,result.text)
  assert.deepEqual(direct.paperChat,result.paperChat)
})

test('小编首轮工具被截短仍能在原项目续问，拒收截短回答和其他会话的历史', async () => {
  for (const fault of historyFaults) {
    const client = fixture()
    shortenFirstTool(client.handlers, fault)
    const run = input => writer(client, input, undefined, () => {})
    if (fault) await assert.rejects(run(body), /reply|context/, fault)
    else {
      const first = await run(body)
      assert.equal(first.text, '修改摘要')
      const second = await run({ ...body, paperChat: first.paperChat, text: '继续检查引用' })
      assert.equal(second.text, '修改摘要')
      assert.equal(second.paperChat.id, first.paperChat.id)
      assert.notEqual(second.paperChat.lastTurn, first.paperChat.lastTurn)
    }
    assert.equal(client.calls.filter(([m]) => m === 'agent.launch').length, 1)
    assert.equal(client.calls.filter(([m]) => m === 'agent.send').length, fault ? 1 : 2)
  }
})

test('a trailing tool can follow the final text only with a matching, complete native turn',async()=>{
  for (const fault of ['','other','pending','short','user','scope','unresolved','running','working','missing']) {
    const {page,journal,command,recover} = compilation()
    delete page.state
    page.limited = false
    page.entries.push({kind:'tool',name:'shell',state:'completed'})
    const final = journal.items.at(-1)
    journal.items.push({...command,itemId:'trailing'})
    if (fault==='other') final.body.blocks[0].text = '不是本轮答案'
    if (fault==='pending') journal.latestTurn.turn.state = 'running'
    if (fault==='short') final.shortened = true
    if (fault==='user') page.entries[0].text = '不同指令'
    if (fault==='scope') final.turnScope = {kind:'turn',turnItemId:'unrelated'}
    if (fault==='unresolved') journal.actionablePromptIds = ['pending']
    if (fault==='running') command.body.state = 'running'
    if (fault==='working') journal.working = true
    if (fault==='missing') journal.items.splice(3,1)
    const result = recover()
    if (fault) await assert.rejects(result,/context|reply/)
    else assert.equal((await result).text,'已完成')
  }
})

test('only a verified own success with no assistant at all reports emptyReply',async()=>{
  const {page,journal,chat,prompt,recover} = compilation()
  page.entries = page.entries.filter(r=>r.role!=='assistant')
  journal.items = journal.items.filter(r=>r.body.role!=='assistant')
  delete page.state
  const result = await recover()
  assert.equal(result.text,'')
  assert.equal(result.emptyReply,true)
  assert.equal(result.paperChat.lastTurn,digest(JSON.stringify([prompt,''])))
  chat.promptHash = digest('another')
  await assert.rejects(recover(), /context/)
  const unrelated = recovery()
  unrelated.page.emptyReply = true
  unrelated.page.entries.pop()
  await assert.rejects(unrelated.recover(), /reply/)
})

test('a long continuing turn still checks the previous saved exchange across a page boundary',async()=>{
  const {client,page,journal,chat,recover} = compilation()
  const prior = [{kind:'message',role:'user',text:'before'},{kind:'message',role:'assistant',text:'previous'}]
  chat.lastTurn = digest(JSON.stringify(prior.map(r=>r.text)))
  journal.hasOlder = true
  journal.window = {oldest:{epoch:'e',sequence:4}}
  const earlier = prior.map(({role,text},index)=>({itemId:'prior'+index,
    turnScope:{kind:'turn',turnItemId:'prior'},
    body:{kind:'message',role,blocks:[{type:'text',text}]}}))
  client.handlers['agentSession.history'] = ({direction}) => ({ok:true,page:direction==='tail' ? journal :
    {...journal,items:earlier,hasOlder:false,window:{oldest:{epoch:'e',sequence:1}}}})
  assert.equal((await recover()).text,'已完成')
  page.entries.unshift({kind:'message',role:'user',text:'unexpected'})
  await assert.rejects(recover(), /context|reply/)
  page.entries.shift()
  earlier[1].body.blocks[0].text = 'edited'
  await assert.rejects(recover(), /context|reply/)
})

test('a long native tool run can page back to its own opener, but never across another epoch or answer', async () => {
  for (const fault of ['', 'epoch', 'turn', 'answer', 'opener', 'workspace']) {
    const {client,recover,page,prompt} = recovery()
    const id = 'branch', cursor = {epoch:'e',sequence:140}
    const message = (itemId,role,text) => ({itemId,turnScope:{kind:'turn',turnItemId:'turn'},
      body:{kind:'message',role,blocks:[{type:'text',text}]}})
    Object.assign(page,{kind:'chat',source:'chat',limited:true,entries:[
      ...Array.from({length:99},()=>({kind:'tool',name:'latex'})),page.entries.at(-1),
    ]})
    const base = {sessionId:id,epoch:'e',fence:4,submissions:[],latestTurn:{
      itemId:'turn',turn:{userItemId:'u1',state:'completed',outcome:'success'},
    }}
    client.handlers['agentSession.history'] = request => {
      assert.equal(request.sessionId,id)
      if (request.direction === 'tail') {
        return {ok:true,page:{...base,hasOlder:true,window:{oldest:cursor},items:[
          message('end','assistant',fault==='answer'?'另一次回答':'已完成'),
        ]}}
      }
      assert.equal(request.direction,'before')
      assert.deepEqual(request.cursor,cursor)
      return {ok:true,page:{...base,hasOlder:false,window:{oldest:{epoch:'e',sequence:1}},
        sessionId:fault==='workspace'?'different':id,epoch:fault==='epoch'?'reset':'e',
        latestTurn:fault==='turn'?{itemId:'another'}:base.latestTurn,
        items:[message('u1','user',fault==='opener'?'不匹配':prompt)]}}
    }
    const job = recover()
    if (fault) await assert.rejects(job,/context|reply/)
    else assert.equal((await job).text,'已完成')
    assert.ok(!client.calls.some(([m])=>m==='agent.send'||m==='agent.launch'))
  }
})

test('mark dispatch before sending, distinguish an explicit refusal from a lost receipt, and never retry',async()=>{
  for (const refused of [true,false]) {
    const client = fixture()
    const frames = []
    const controller = new AbortController()
    const control = new TurnControl(client,controller.signal,frame=>frames.push(frame),()=>{})
    client.handlers['agent.send'] = () => {
      assert.deepEqual(frames,[{dispatching:true}])
      if (refused) return {status:'refused'}
      throw Error('connection')
    }
    await assert.rejects(writer(client,body,undefined,()=>{},controller.signal,control),
      {message:refused?'agent_failure':'send'})
    assert.deepEqual(frames,[{dispatching:true}])
    assert.equal(client.calls.filter(([m])=>m==='agent.send').length,1)
  }
})

test('read-only recovery proves the original receipt and returns only the original instruction and answer', async () => {
  const {client,chat,page,done,recover,prompt} = recovery()
  let waits = 0
  client.handlers['agent.wait'] = ({requestId,timeoutMs}) => {
    assert.equal(requestId,chat.requestId)
    assert.ok(timeoutMs <= 5000)
    if (!waits++) return {status:'timed_out',requestId,stage:'queued'}
    return done
  }
  const expected = {text:'已完成',userInstruction:'修改摘要',
    paperChat:{id:'branch',lastTurn:digest(JSON.stringify([prompt,'已完成']))}}
  assert.deepEqual(await recover(),expected)
  page.entries[0].createdAt = 1740000000000
  page.entries[1].createdAt = '2026-01-01T00:00:00Z'
  const [instruction,text] = prompt.split('\n\n')
  assert.deepEqual(await recover({instruction,text}),{...expected,
    startedAt:1740000000000,finishedAt:'2026-01-01T00:00:00Z'})
  await assert.rejects(recover({instruction,text:'different'}),/context/)
  assert.ok(client.calls.every(([m])=>recoveryReads.has(m)))
})

test('recovery never uses a stale or foreign reply, incomplete receipt, shared turn, or partial output', async () => {
  for (const mutate of [
    f => { f.done.requestId = 'other' },
    f => { f.done.orcaSessionId = 'another' },
    f => { f.done.turn = 'shared' },
    f => { f.done.status = 'fenced' },
    f => { f.page.entries.at(-1).shortened = true },
    f => { f.page.entries[0].text = 'other request' },
    f => { f.page.state = 'working' },
    f => { f.chat.lastTurn = '1'.repeat(64) },
    f => { f.chat.requestId = '' },
    f => { f.page.entries.push(...f.page.entries) },
  ]) {
    const f = recovery()
    mutate(f)
    await assert.rejects(f.recover(),/turn|pending|context|reply/)
    assert.ok(f.client.calls.every(([m])=>recoveryReads.has(m)))
  }
})

test('lost transport, pending permission and explicit terminal failure are distinct and never return a preview', async () => {
  for (const [change,reason] of [
    [{status:'timed_out',stage:'turn_running',blockedOn:'question'},'pending'],
    [{status:'unproven',reason:'receipt_unavailable'},'transport'],
    [{outcome:'timed_out'},'agent_timeout'],[{outcome:'failure'},'agent_failure'],
    [{outcome:'cancellation'},'agent_failure'],
  ]) {
    const f = recovery()
    Object.assign(f.done,change)
    await assert.rejects(f.recover(),{message:reason})
  }
})

test('小编仅能在明确确认、目录匹配且本地没有同名 Bot 时单独创建', async () => {
  const calls = []
  const options = { defaultAgent: 'codex', agents: [{id:'codex', models:[], permissions:['ask']}] }
  const client = { ...fixture([]), creationOptions: async () => options,
    createBot: async fields => {calls.push(fields); return {state:'created'}} }
  const create = {op:'create', confirm:true, fields:{agent:'codex',name:'other',purpose:'生成 LaTeX 代码', permissionMode:'ask'}}
  assert.deepEqual(await writer(client,{op:'options'}),options)
  assert.deepEqual(await writer(client,{...create,confirm:false}),{state:'rejected'})
  assert.deepEqual(await writer(client,{...create,live:{}}),{state:'rejected'})
  assert.deepEqual(await writer(client,{...create,fields:{...create.fields,permissionMode:'auto'}}),{state:'rejected'})
  assert.deepEqual(await writer({...client,call:fixture([{...bot,paused:true}]).call},create),{state:'existing'})
  assert.equal(calls.length,0)
  assert.deepEqual(await writer(client,create),{state:'created'})
  assert.deepEqual(calls,[{name:'小编',agent:'codex',seed:{purpose:'生成 LaTeX 代码'},permissionMode:'ask'}])
})
