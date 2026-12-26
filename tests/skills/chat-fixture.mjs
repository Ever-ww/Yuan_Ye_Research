import { once } from 'node:events'
import { createServer } from 'node:http'
import { createSkillsAgent } from '../../backend/src/orca/skills-agent.mjs'

export async function chatFixture(t, { empty = false, hold = false, approve = false, web, getSkills = async () => ({}),
  toolReply = false, outcome = 'success' } = {}) {
  const created = [], turns = [], decisions = [], calls = []
  const bot = { name:'小技', id:'private-bot', hostId:'local', agent:'codex' }
  const choices = {
    defaultAgent:'codex', agents:[{id:'codex', permissions:['ask'],
      models:[{id:'demo',label:'Demo',efforts:[{id:'low',label:'Low'}]}]}],
  }
  const sessions = new Map()
  const finish = Promise.withResolvers()
  let waitOnce = false
  const history = ({sessionId}) => {
    const {entries, turn, working, extra} = sessions.get(sessionId)
    const turnScope = {kind:'turn',turnItemId:'turn'}
    const items = [
      {itemId:'orca:operation',sequence:1,turnScope,
        body:{kind:'message',role:'user',blocks:[{type:'text',text:turn?.text}]}},
      {itemId:'tool',sequence:2,turnScope,
        body:{kind:'tool-call',name:'github_search',state:'completed',input:{token:'secret-marker'},
          output:{head:'sensitive-marker https://github.com/demo/plot'}}},
      {itemId:'stream',sequence:3,turnScope,
        body:{kind:'message',role:'assistant',blocks:[{type:'text',text:working ? '正在匹配' : entries.at(-1).text}]}},
    ]
    if (approve) items.push({itemId:'private-card',sequence:4,revision:2,turnScope,body:{
      kind:'approval',title:'查询仓库',resolution:{state:'pending'},
      options:[{id:'private-option',label:'允许一次',intent:'allow_once'}],
    }})
    const submissions = [{clientMessageId:'operation',dispatchState:'accepted',payloadFingerprint:'proof'}]
    if (extra) {
      items.push({itemId:'orca:more', sequence:2, turnScope,
        body:{kind:'message',role:'user',blocks:[{type:'text',text:extra.text}]}})
      submissions.push({clientMessageId:'more', dispatchState:'accepted',payloadFingerprint:'proof2',
        answeredInTurn:{via:'steer',turnItemId:'turn'}})
    }
    return {ok:true,page:{sessionId,epoch:'sample',fence:1,items,working,
      latestTurn:{itemId:'turn',turn:{turnId:'private-turn',userItemId:'orca:operation',
        ...(working ? {state:'running'} : {state:'completed',outcome:'success'})}},
      actionablePromptIds:approve?['private-card']:[],
      submissions}}
  }
  const handlers = {
    'bots.list': () => ({botsEnabled:true,bots:empty && !created.length ? [] : [bot]}),
    'preflight.installedAgents': () => ({agents:['codex']}),
    'settings.getAgentLaunch': () => ({settings:{agentChoices:{defaults:{codex:{model:'demo',options:{effort:'low'}}}}}}),
    'bots.agentChoices': () => ({newChatAgents:[{agent:'codex'}]}),
    'bots.session.start': ({botId}) => {
      if (botId !== bot.id) throw Error('wrong bot')
      const sessionId = 'private-side-' + sessions.size
      sessions.set(sessionId,{entries:[]})
      return {sessionId}
    },
    'bots.chats': () => ({bot:bot.name,chats:[...sessions.keys()].map(id => ({id,home:false,closed:false}))}),
    'agent.read': ({id}) => ({agent:'codex', orcaSessionId:id,entries:sessions.get(id).entries}),
    'agentSession.history': history,
    'agentSession.options': () => ({current:{model:'demo',effort:'low'},steering:'inject'}),
    'agentSession.respondToApproval': fields => {
      decisions.push(fields)
      return {ok:true,value:{itemId:fields.itemId,revision:3,resolution:{state:'resolved',selectedOptionId:fields.optionId}}}
    },
    'agent.send': input => {
      const entry = sessions.get(input.id)
      if (input.now) entry.extra = input
      else { entry.turn = input; delete entry.extra }
      entry.entries.push({kind:'message',role:'user',text:input.text})
      entry.working = true
      const requestId = String(turns.push(input))
      return {status:'accepted',receipt:{requestId,orcaSessionId:input.id,
        chat:{sessionId:input.id,epoch:'sample',operationId:input.now?'more':'operation',
          fingerprint:input.now?'proof2':'proof',fence:1}}}
    },
    'agent.wait': async ({requestId}) => {
      const { id } = turns[Number(requestId)-1]
      if (approve && !waitOnce) {
        waitOnce = true
        return {status:'timed_out',blockedOn:'permission',requestId,orcaSessionId:id}
      }
      if (hold) await finish.promise
      const entry = sessions.get(id)
      if (toolReply) entry.entries.push({kind:'tool',name:'github_search',text:'sensitive-marker'})
      if (entry.working)
        entry.entries.push({kind:'message',role:'assistant',text:'推荐 [TikZ](https://github.com/demo/plot)。'})
      entry.working = false
      return {status:'done',turn:entry.extra?'shared':'own',outcome,requestId,orcaSessionId:id}
    },
  }
  const api = createSkillsAgent({getSkills, getTransport: async () => ({
    call:async (method,params) => {
      calls.push(method)
      return handlers[method](params)
    },
    optionEnvelope:(sessionId, fence) => ({sessionId,fence}),
    creationOptions:() => choices,
    createBot:async value => { created.push(value); return {state:'created'} },
  })})
  const server = createServer((req,res) => api(req,res,() => {
    const route = req.url.split('?')[0]
    if (web && web[route]) return res.writeHead(200,{'content-type':web[route][0]}).end(web[route][1])
    res.writeHead(404).end()
  }))
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async () => {
    finish.resolve()
    await api.shutdown()
    server.closeAllConnections()
    server.close()
  })
  const origin = 'http://127.0.0.1:' + server.address().port
  const base = origin + '/api/skills/agent'
  const state = async (session='') => (await fetch(base+'?session='+session)).json()
  const post = (op,body,session='',headers={}) => fetch(base+'/'+op+'?session='+session,{
    method:'POST',headers:{origin,'content-type':'application/json','x-yy-action':'1',...headers},
    body:JSON.stringify(body),
  })
  return {state,post,origin,base,turns,created,decisions,calls,handlers,finish:finish.resolve}
}
