import test from 'node:test'
import assert from 'node:assert/strict'
import { writer } from '../../backend/src/write/orca-writer.cjs'
import { WriterControl } from '../../backend/src/write/orca-steer.cjs'
import { PromptCards } from '../../backend/src/write/orca-prompts.cjs'
import { projectHandlers } from './orca-workspace.cjs'

const id = 'session-private'
const cwd = process.cwd()
const bot = {id:'writer',name:'小编',agent:'codex',hostId:'local',launch:{model:'demo'}}
const job = {op:'write',botId:bot.id,name:bot.name,agent:bot.agent,model:'demo',paperChat:null,
  cwd,instruction:'改稿',text:'编译',prompts:true}
const prompt = job.instruction + '\n\n' + job.text
const receipt = {requestId:'request',orcaSessionId:id,chat:{
  sessionId:id,epoch:'epoch',fence:3,operationId:'message',fingerprint:'proof',
}}
const turnScope = {kind:'turn',turnItemId:'turn-private'}
function approval() {
  return {kind:'approval',title:'应用修改',toolName:'edit',description:'修改摘要',detail:'paper.tex',
    personOnly:true,declineFeedback:true,decisionReason:'需要作者选择',
    subject:{kind:'plan',text:'保留原有公式'},resolution:{state:'pending'},options:[
      {id:'native-allow',label:'允许一次',intent:'allow_once'},
      {id:'native-reject',label:'拒绝',intent:'reject_once'},
    ]}
}
function question() {
  return {kind:'question',resolution:{state:'pending'},questions:[
    {id:'native-query-1',question:'选哪几项？',header:'选择',multiSelect:true,
      options:[{id:'native-X',label:'X',preview:'预览'},{id:'native-Y',label:'Y'}]},
    {id:'native-query-2',question:'补充说明',freeTextQuestionId:'native-query-2',multiSelect:false,
      freeTextInput:{placeholder:'请填写'},options:[]},
    {id:'native-query-3',question:'可选项',skippable:true,multiSelect:false,options:[{id:'native-Z',label:'Z'}]},
  ]}
}

function fixture(body = approval()) {
  const row = {itemId:'request-private',sequence:2,revision:7,turnScope,body}
  const page = {sessionId:id,epoch:'epoch',fence:3,working:true,actionablePromptIds:[row.itemId],
    latestTurn:{itemId:turnScope.turnItemId,turn:{state:'running',turnId:'T',userItemId:'orca:message'}},
    submissions:[{clientMessageId:'message',dispatchState:'accepted',payloadFingerprint:'proof'}],
    items:[{itemId:'orca:message',sequence:1,turnScope,
      body:{kind:'message',role:'user',blocks:[{type:'text',text:prompt}]}},row]}
  const frames = [],calls = [],answers = [],records = []
  const signal = new AbortController()
  const visible = Promise.withResolvers(), finish = Promise.withResolvers()
  let sent = false, waits = 0
  const reason = body.kind === 'approval' ? 'permission' : 'question'
  function response(params) {
    answers.push(params)
    return {ok:true,value:{itemId:row.itemId,revision:row.revision+1,resolution:{
      state:'resolved',selectedOptionId:params.optionId,answers:params.answers,feedback:params.feedback,
    }}}
  }
  const handlers = {
    ...projectHandlers(id),
    'bots.list':()=>({botsEnabled:true,bots:[bot]}),
    'preflight.installedAgents':()=>({agents:['codex']}),
    'settings.getAgentLaunch':()=>({settings:{}}),
    'bots.agentChoices':()=>({newChatAgents:[{agent:'codex'}]}),
    'agentSession.options':()=>({current:{model:'demo'},steering:'none'}),
    'agentSession.history':()=>({ok:true,page:structuredClone(page)}),
    'agentSession.respondToApproval':response,
    'agentSession.respondToQuestion':response,
    'agent.read':()=>({agent:'codex',orcaSessionId:id,entries:sent ? [
      {kind:'message',role:'user',text:prompt},{kind:'message',role:'assistant',text:'已完成'},
    ] : []}),
    'agent.send':()=>{sent=true;return {status:'accepted',receipt}},
    'agent.wait':()=>waits++ ? finish.promise :
      {status:'timed_out',requestId:'request',orcaSessionId:id,stage:'turn_running',blockedOn:reason},
  }
  const transport = {
    call:async(method,params)=>{calls.push(method);return handlers[method](params)},
    launchProject:(target,launch)=>transport.call('agent.launch',{...launch,target}),
    optionEnvelope:(sessionId,fence,fields,method)=>({sessionId,fence,method}),
    subscribe:async (_live,_id,_accept,stop)=>new Promise(resolve=>stop.addEventListener('abort',resolve,{once:true})),
  }
  const record = value=>records.push(value)
  const control = new WriterControl(transport,signal.signal,frame=>{
    frames.push(frame)
    if (frame.blockedOn) visible.resolve(frame)
  },record,false)
  const cards = new PromptCards(transport,cwd,id,signal.signal,control.emit)
  cards.open(receipt,prompt,async()=>structuredClone(page))
  const run = extra=>writer(transport,{...job,...extra},()=>{},record,signal.signal,control)
  const complete = ()=>finish.resolve({requestId:'request',orcaSessionId:id,status:'done',turn:'own',outcome:'success'})
  async function respond(command) {
    const seq = frames.length + 1
    control.command({id:seq,promptId:frames.findLast(f=>f.prompt)?.prompt.id,...command})
    await control.promptInflight
    return frames.find(frame=>frame.id===seq)?.status
  }
  return {frames,calls,answers,handlers,signal,row,page,control,cards,run,complete,respond,
    visible:visible.promise,refresh:()=>cards.observe(reason)}
}

test('ordinary and live Write both expose a scoped card on non-steerable harnesses, never answer automatically',async()=>{
  for (const live of [undefined,{}]) {
    const f = fixture()
    const pending = f.run({live})
    const {blockedOn,prompt:card} = await f.visible
    assert.equal(blockedOn,'permission')
    assert.equal(card.kind,'approval')
    assert.equal(card.personOnly,true)
    assert.deepEqual(card.options.map(o=>o.id),['o1','o2'])
    assert.match(card.detail,/paper\.tex[\s\S]*保留原有公式/)
    assert.doesNotMatch(JSON.stringify(card),/private|native-|epoch|proof/)
    assert.equal(f.answers.length,0)
    assert.equal(await f.respond({optionId:'o2',feedback:'不修改'}),'accepted')
    assert.deepEqual(f.answers,[{
      itemId:'request-private',expectedRevision:7,optionId:'native-reject',feedback:'不修改',
      envelope:{sessionId:id,fence:3,method:'agentSession.respondTo:approval'},
    }])
    assert.deepEqual(f.frames.at(-1),{blockedOn:''})
    assert.equal(await f.respond({optionId:'o1'}),'inactive')
    f.complete()
    assert.equal((await pending).text,'已完成')
    assert.equal(f.calls.filter(m=>m==='agent.send').length,1)
    assert.equal(f.answers.length,1)
    assert.ok(!f.calls.includes('agentSession.setOption'))
  }
})

test('without an interactive owner Write only emits the existing blocked reason',async()=>{
  const f = fixture()
  const pending = f.run({prompts:false})
  assert.deepEqual(await f.visible,{blockedOn:'permission'})
  assert.equal(await f.respond({promptId:'forged',optionId:'o1'}),'inactive')
  assert.equal(f.answers.length,0)
  f.complete()
  await pending
})

test('grouped questions translate opaque UI aliases back to original IDs with no chat message',async()=>{
  const f = fixture(question())
  const pending = f.run()
  const {prompt:card} = await f.visible
  assert.deepEqual(card.questions.map(q=>q.id),['q1','q2','q3'])
  assert.equal(card.questions[1].freeText,true)
  assert.equal(card.questions[2].skippable,true)
  assert.doesNotMatch(JSON.stringify(card),/native-/)
  const answers = [{questionId:'q1',optionIds:['o1','o2']},{questionId:'q2',optionIds:[],other:'说明'},
    {questionId:'q3',optionIds:[]}]
  for (const invalid of [
    {answers:answers.slice(1)}, {answers:[answers[0],answers[0],answers[2]]},
    {answers:[{...answers[0],optionIds:['o1','o1']},...answers.slice(1)]},
    {answers:[{...answers[0],other:'unexpected'},...answers.slice(1)]},
    {answers:[answers[0],{...answers[1],attachments:['private']},answers[2]]},
    {answers:[answers[0],{...answers[1],other:'  '},answers[2]]},
    {answers:[answers[0],{...answers[1],other:'1'.repeat(48*1024)},answers[2]]},
    {answers,optionId:'o1'},
  ]) assert.equal(await f.respond(invalid),'refused')
  assert.equal(f.answers.length,0)
  assert.equal(await f.respond({answers}),'accepted')
  assert.equal(f.answers[0].envelope.method,'agentSession.respondTo:question')
  assert.deepEqual(f.answers[0].answers,[
    {questionId:'native-query-1',optionIds:['native-X','native-Y']},
    {questionId:'native-query-2',optionIds:[],other:'说明'},
    {questionId:'native-query-3',optionIds:[]},
  ])
  f.complete()
  await pending
})

test('question free text and native ungrouped fallback q1 respect mutually exclusive choices',async()=>{
  for (const free of [true,false]) {
    const f = fixture({kind:'question',question:'如何改写？',resolution:{state:'pending'},
      options:[{id:'native-pick',label:'简明'}],...(free &&
        {freeTextQuestionId:'native-text',freeTextInput:{allowEmpty:true}})})
    await f.refresh()
    const send = answer=>f.cards.answer({id:1,promptId:f.frames[0].prompt.id,
      answers:[{questionId:'q1',...answer}]})
    assert.equal(await send({optionIds:['o1'],other:'X'}),'refused')
    assert.equal(await send(free ? {optionIds:[],other:''} : {optionIds:['o1']}),'accepted')
    assert.equal(f.answers[0].answers[0].questionId,free?'native-text':'q1')
  }
})

test('foreign or stale ownership, unavailable or incomplete cards cannot be displayed or answered',async()=>{
  const mutations = [
    f=>{f.page.epoch='other'}, f=>{f.page.fence++}, f=>{f.page.sessionId='other'},
    f=>{f.page.submissions[0].payloadFingerprint='wrong'},f=>{f.page.submissions[0].dispatchState='pending'},
    f=>{f.page.latestTurn.turn.userItemId='different'},f=>{f.page.items[0].body.blocks[0].text='other'},
    f=>{f.page.latestTurn.turn.steered=true},
    f=>{f.page.items.push({...f.page.items[0],itemId:'different',sequence:5})},
    f=>{f.page.actionablePromptIds=[]},f=>{f.row.turnScope={kind:'turn',turnItemId:'old'}},
    f=>{f.row.turnScope={kind:'thread'}},f=>{f.row.shortened=true},
    f=>{f.row.agentId='subagent'},f=>{f.row.producerKind='background'},
    f=>{f.row.body.resolution.state='resolved'},f=>{f.row.revision=0},
    f=>{f.row.body.subject={kind:'url',url:'https://example.org'}},
    f=>{f.row.body.subject={kind:'unknown'}},f=>{f.row.body.detail='Authorization: Bearer not-a-real-key'},
    f=>{f.row.body.detail='x'.repeat(50*1024)},f=>{f.row.body.title='bad\x1b[31m'},
    f=>{f.handlers['session.tabs.list']=()=>({worktree:'wrong',tabs:[]})},
  ]
  for (const change of mutations) {
    const before = fixture()
    change(before)
    await before.refresh()
    assert.deepEqual(before.frames,[{blockedOn:'permission'}])
    const after = fixture()
    await after.refresh()
    change(after)
    assert.equal(await after.cards.answer({id:1,promptId:after.frames[0].prompt.id,optionId:'o1'}),'inactive')
    assert.equal(after.answers.length,0)
  }
})

test('a temporary journal read failure does not clear the alias or bypass the fresh check on click',async()=>{
  const f = fixture()
  const pending = f.run()
  const frame = await f.visible
  const read = f.handlers['agentSession.history']
  f.handlers['agentSession.history'] = ()=>{throw Error('lost')}
  await f.control.blocked('permission')
  await f.control.blocked('')
  f.handlers['agentSession.history'] = read
  await f.control.blocked('permission')
  assert.deepEqual(f.frames.filter(frame=>'blockedOn' in frame),[frame])
  f.row.body.detail = 'changed without revision'
  assert.equal(await f.respond({optionId:'o1'}),'inactive')
  assert.equal(f.answers.length,0)
  f.complete()
  await pending
})

test('only earliest active card is shown, refresh deduplicates it and changed revisions invalidate prior clicks',async()=>{
  const f = fixture()
  f.page.items.push({...f.row,itemId:'next',sequence:4,body:question()})
  f.page.actionablePromptIds.push('next')
  await f.refresh()
  await f.refresh()
  assert.equal(f.frames.length,1)
  const previous = f.frames[0].prompt
  f.row.revision++
  await f.refresh()
  assert.notEqual(previous.id,f.frames[1].prompt.id)
  assert.equal(await f.cards.answer({id:1,promptId:previous.id,optionId:'o1'}),'inactive')
  f.row.body.resolution.state='resolved'
  f.page.actionablePromptIds.shift()
  await f.refresh()
  assert.equal(f.frames.at(-1).blockedOn,'question')
  assert.equal(f.answers.length,0)
})

test('invalid choices do not dispatch and an uncertain or rejected native answer is never replayed',async()=>{
  for (const [result,expected] of [[null,'unknown'],[{ok:false,refusal:{code:'stale'}},'unsupported'],
    [{ok:true,value:{itemId:'other',revision:8,resolution:{state:'resolved'}}},'unknown']]) {
    const f = fixture()
    const pending = f.run()
    const {prompt:card} = await f.visible
    for (const input of [{optionId:'native-allow'},{optionId:'o1',feedback:'no'},{optionId:'o2',instruction:'x'},
      {optionId:'o2',itemId:'other'},{optionId:'o2',feedback:' '.repeat(20000)}]) {
      assert.equal(await f.respond(input),'refused')
    }
    f.handlers['agentSession.respondToApproval'] = ()=>{
      if (!result) throw Error('lost')
      return result
    }
    assert.equal(await f.respond({optionId:'o1'}),expected)
    await f.control.blocked('permission')
    assert.equal(await f.respond({promptId:card.id,optionId:'o1'}),'inactive')
    assert.equal(f.calls.filter(method=>method==='agentSession.respondToApproval').length,1)
    assert.deepEqual(f.frames.filter(x=>x.prompt).length,1)
    f.complete()
    await pending
  }
})
