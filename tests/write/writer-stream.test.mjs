import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve } from 'node:path'
import { build } from 'vite'

const bundle = await build({
  configFile:false, logLevel:'error',
  build:{ write:false, minify:false, lib:{
    entry:resolve('frontend/src/plugins/write/writer-stream.ts'), formats:['es'],
  }},
})
const code = (Array.isArray(bundle) ? bundle[0] : bundle).output.find(f => f.type === 'chunk').code
const {writerReply} = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
const final = {done:true, text:'确认的结果', files:['main.tex'], revision:'new'}
const endpoint = '/projects/p/assistant'
const url = '/api/write' + endpoint
const requestBody = {turnId:'original',conversationId:'one',instruction:'只发送一次'}
const stream = (...frames) => new Response(frames.map(f => JSON.stringify(f) + '\n').join(''), {
  headers:{'Content-Type':'application/x-ndjson'},
})
function fixture(t, responses, recover = true) {
  const saved = globalThis.window
  globalThis.window = globalThis
  t.after(() => { globalThis.window = saved })
  const calls = [], updates = []
  t.mock.method(globalThis,'fetch',async (path, init) => {
    calls.push(path)
    assert.deepEqual(JSON.parse(init.body), requestBody)
    const next = responses.shift()
    if (next instanceof Error) throw next
    assert.ok(next,'no extra calls')
    return next
  })
  const read = () => writerReply({
    url:endpoint,body:requestBody,signal:new AbortController().signal,
    canRecover:()=>recover,reconnecting:()=>updates.push('recover'),
    preview:delta=>updates.push(delta),
  })
  return {calls,updates,read}
}

test('Write 断流保留原轮，只从恢复地址读取完整回答', async t => {
  const {calls,updates,read} = fixture(t,[stream({delta:'临时文本'}),stream({delta:'',recovering:true},final)])
  assert.deepEqual(await read(),final)
  assert.deepEqual(calls,[url,url+'/recover'])
  assert.deepEqual(updates,['临时文本','recover','recover'])
})
test('Write 收到代理超时或网络异常立即重连，恢复请求也不会重新发送给模型', async t => {
  const {calls,read} = fixture(t,[new Response('',{status:504}),new TypeError('lost'),stream(final)])
  assert.deepEqual(await read(),final)
  assert.deepEqual(calls,[url,url+'/recover',url+'/recover'])
})
test('Write 收到 Agent 明确超时不再重试', async t => {
  const {calls,read} = fixture(t,[stream({reason:'agent_timeout',error:'Agent 已超时'})])
  await assert.rejects(read,/Agent 已超时/)
  assert.deepEqual(calls,[url])
})
test('Write 区分未确认状态和已核实无文件更改的失败任务', async t => {
  const receipt = {error:'已停止',files:[],before:'v1',revision:'v1'}
  const {calls,read} = fixture(t,[stream({error:'状态未确认'}),stream(receipt)])
  await assert.rejects(read, error => error.message === '状态未确认' && error.outcome === undefined)
  await assert.rejects(read, error => {
    assert.deepEqual(error.outcome,receipt)
    return true
  })
  assert.deepEqual(calls,[url,url])
})
test('Write 主动停止或旧服务不自动恢复', async t => {
  const {calls,read} = fixture(t,[stream({delta:'预览'})],false)
  await assert.rejects(read,/连接中断/)
  assert.deepEqual(calls,[url])
})
