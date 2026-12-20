'use strict'

// A local RPC fixture for the Python -> writer process -> Python round trip.
// No connection to a running Orca instance and no model, session or pairing.
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const { projectHandlers } = require('./orca-workspace.cjs')

module.exports = function promptPipe(cwd) {
  const sessionId = 'pipe-chat'
  const receipt = { requestId:'pipe-request', orcaSessionId:sessionId,
    chat:{sessionId, epoch:'epoch', fence:1, operationId:'op', fingerprint:'sent'} }
  const turnScope = { kind:'turn', turnItemId:'current' }
  const cards = [
    {kind:'approval', title:'申请编译', detail:'latexmk main.tex',
      options:[{id:'native-no',label:'拒绝',intent:'reject_once'}]},
    {kind:'question', question:'需要什么风格？', freeTextQuestionId:'native-style', options:[]},
  ]
  let sent, step = 0
  function resolve({itemId, expectedRevision, optionId, answers, envelope}) {
    assert.equal(expectedRevision,1)
    assert.equal(itemId,'native-item-' + step)
    assert.equal(envelope.sessionId, sessionId)
    assert.equal(envelope.expectedRuntimeFence,1)
    assert.equal(envelope.payloadFingerprint, 'agentSession.respondTo:' + cards[step].kind)
    if (step === 0) assert.equal(optionId,'native-no')
    else assert.deepEqual(answers,[{questionId:'native-style', optionIds:[], other:'简洁\n保留原意'}])
    step++
    return {ok:true, value:{itemId, revision:2, resolution:{state:'resolved',selectedOptionId:optionId,answers}}}
  }
  const handlers = {
    ...projectHandlers(sessionId,cwd),
    'bots.list': () => ({botsEnabled:true,bots:[{id:'bot',agent:'codex',hostId:'local',name:'小编'}]}),
    'settings.getAgentLaunch': () => ({settings:{}}),
    'preflight.installedAgents': () => ({agents:['codex']}),
    'bots.agentChoices': () => ({newChatAgents:[{agent:'codex'}]}),
    'agentSession.options': () => ({current:{},steering:'none'}),
    'agent.send': ({text}) => {
      assert.equal(sent,undefined)
      sent = text
      return {status:'accepted',receipt}
    },
    'agent.wait': async () => {
      await delay(20)
      return {...receipt, ...(step === cards.length ? {status:'done',outcome:'success',turn:'own'} :
        {status:'timed_out',stage:'turn_running',blockedOn:step ? 'question' : 'permission'})}
    },
    'agentSession.history': () => {
      const itemId = 'native-item-' + step
      return {ok:true, page:{sessionId, epoch:'epoch',fence:1,working:true,actionablePromptIds:[itemId],
        latestTurn:{itemId:'current',turn:{state:'running',turnId:'T',userItemId:'orca:op'}},
        submissions:[{clientMessageId:'op',dispatchState:'accepted',payloadFingerprint:'sent'}],
        items:[{itemId:'orca:op',sequence:1,turnScope,body:{kind:'message',role:'user',blocks:[{type:'text',text:sent}]}},
          {itemId,sequence:2+step,revision:1,turnScope,body:{...cards[step],resolution:{state:'pending'}}}]}}
    },
    'agentSession.respondToApproval': resolve,
    'agentSession.respondToQuestion': resolve,
    'agent.read': () => ({agent:'codex',orcaSessionId:sessionId,entries:sent ? [
      {kind:'message',role:'user',text:sent},{kind:'message',role:'assistant',text:'完成校对'},
    ] : []}),
  }
  return class {
    async call(method,params) { return {ok:true,result:await handlers[method](params)} }
  }
}
