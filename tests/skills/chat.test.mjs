import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chatFixture } from './chat-fixture.mjs'
import { historyFaults, shortenFirstTool } from '../integration/shortened-tool.mjs'

async function events(response) {
  assert.equal(response.status,200)
  return (await response.text()).trim().split('\n').map(line=>JSON.parse(line))
}
const send = {instruction:'查找可编辑图表',live:false,sources:['demo/plot']}
const review = {confirm:true, content:JSON.stringify({name:'plot', instructions:'请审查此段\n\n未信任资料示例'})}

test('小技查阅笔记仅传服务端路径，审查第三方技能不带笔记权限或历史', async t => {
  const previous = process.env.YY_NOTE_DATA
  const vault = await mkdtemp(join(tmpdir(), 'yy-finder-notes-'))
  t.after(async () => {
    if (previous === undefined) delete process.env.YY_NOTE_DATA
    else process.env.YY_NOTE_DATA = previous
    await rm(vault, { recursive: true, force: true })
  })
  process.env.YY_NOTE_DATA = vault
  await writeFile(join(vault, 'private.md'), 'private-note-body-confidential')
  const f = await chatFixture(t)
  const { session } = await f.state()
  const file = fileURLToPath(new URL('../../backend/src/yy/skills/yy-note-read/SKILL.md', import.meta.url))
  const reader = { name: 'yy-note-read', file, vault }
  assert.equal((await f.post('send', { ...send, noteReader: reader }, session)).status, 400)
  assert.equal((await f.post('review', { ...review, noteReader: reader })).status, 400)
  assert.equal(f.turns.length, 0)
  delete process.env.YY_NOTE_DATA
  const profile = process.env.YY_SKILLS_DATA
  process.env.YY_SKILLS_DATA = join(vault, 'isolated')
  try {
    assert.equal((await f.post('send', { ...send, instruction:'/yy-note-read 检索' }, session)).status,409)
    assert.equal(f.turns.length,0)
  } finally {
    process.env.YY_NOTE_DATA = vault
    if (profile === undefined) delete process.env.YY_SKILLS_DATA
    else process.env.YY_SKILLS_DATA = profile
  }
  for (const instruction of ['/yy-note-read 根据笔记查绘图技能', '继续从 Note 查找']) {
    const result = await events(await f.post('send', { ...send, instruction }, session))
    assert.equal(result.at(-1).type, 'done')
    const prompt = f.turns.at(-1).text
    const query = JSON.parse(prompt.trim().split('\n').at(-1))
    assert.deepEqual(query.noteReader, reader)
    assert.equal(query.request, instruction)
    assert.match(prompt, /只读.*不得外发笔记或本机路径/)
    assert.doesNotMatch(prompt, /private-note-body-confidential/)
    const visible = JSON.stringify([result, await f.state(session)])
    assert.ok(!visible.includes(basename(vault)))
    assert.doesNotMatch(visible, /SKILL\.md|private-note-body-confidential/)
  }
  assert.equal((await f.post('review', review)).status, 200)
  const audit = f.turns.at(-1)
  assert.notEqual(audit.id, f.turns[0].id)
  assert.ok(!audit.text.includes(basename(vault)))
  assert.doesNotMatch(audit.text, /yy-note-read|noteReader|private-note-body-confidential|根据笔记查绘图技能/)
})

test('审查须明确确认且仅限同源，拒绝指定对话、注入授权、异常内容和疑似凭据', async t => {
  const f = await chatFixture(t)
  const {session} = await f.state()
  assert.equal((await f.post('review',review,'',{origin:'https://other.invalid'})).status,403)
  assert.equal((await f.post('review',review,session)).status,400)
  const file = {file:'demo.py', text:'content', truncated:false}
  for (const extras of [{token:'private'}, {excerpts:Array(5).fill(file)}, {files:null},
    {excerpts:[{...file,text:'b'.repeat(3001)}]}, {excerpts:[{...file,cmd:'run'}]}]) {
    const content = JSON.stringify({...JSON.parse(review.content),...extras})
    assert.equal((await f.post('review',{confirm:true,content})).status,400)
  }
  assert.equal((await f.post('review',{confirm:true,content:'{"name":"x","instructions":"\\u006frca://pair?code=test"}'})).status,400)
  for (const values of [{confirm:undefined}, {confirm:false}, {confirm:1}, {sharedSkills:{}},
    {selection:{permissionMode:'auto'}}, {content:'not JSON'}, {content:'{}'}, {content:null}]) {
    assert.equal((await f.post('review',{...review,...values})).status,400)
  }
  for (const instructions of [' ', 'x'.repeat(16001), 'github_pat_example_do_not_send',
    '-----BEGIN PRIVATE KEY-----', 'sk-example_do_not_send_12345', 'orca://pair?code=test']) {
    const content = JSON.stringify({name:'plot',instructions})
    assert.equal((await f.post('review',{confirm:true,content})).status,400)
  }
  assert.deepEqual(f.calls,[])
})

test('每次审查都是全新小技支线，既不读取日常技能和聊天，也不污染用户当前会话', async t => {
  const consumers = []
  const f = await chatFixture(t,{getSkills:async consumer => {
    consumers.push(consumer)
    return {guide:'D:/private/finder-guide/SKILL.md'}
  }})
  const {session} = await f.state()
  await events(await f.post('send',send,session))
  const previous = await f.state()
  assert.match(f.turns[0].text,/finder-guide/)
  for (let i=0; i<2; i++) {
    const response = await f.post('review',review)
    assert.equal(response.status,200)
    assert.deepEqual(await response.json(),{text:'推荐 [TikZ](https://github.com/demo/plot)。'})
    const turn = f.turns.at(-1)
    assert.deepEqual(Object.keys(turn).sort(),['id','text'])
    assert.match(turn.text,/静态审查/)
    assert.match(turn.text,/不调用工具/)
    assert.match(turn.text,/不作安全保证/)
    assert.doesNotMatch(turn.text,/finder-guide|sharedSkills|查找可编辑图表|demo\/plot/)
    assert.ok(turn.text.endsWith(review.content))
    assert.deepEqual(await f.state(),previous)
  }
  assert.equal(new Set(f.turns.map(turn=>turn.id)).size,3)
  assert.deepEqual(consumers,['finder'])
  await events(await f.post('send',{...send,instruction:'继续比较'},session))
  assert.equal(f.turns.at(-1).id,f.turns[0].id)
  assert.doesNotMatch(f.turns.at(-1).text,/未信任资料示例/)
})

test('审查拒收带工具的回复，遇到审批、超时或原生失败时不授权、不重发、不返回局部结果', async t => {
  for (const [options,reason] of [
    [{approve:true}, /已停止/], [{toolReply:true}, /无法核对/],
    [{outcome:'timed_out'}, /超时/], [{outcome:'failure'}, /失败/],
  ]) {
    const f = await chatFixture(t,options)
    const previous = await f.state()
    const response = await f.post('review',review)
    assert.equal(response.status,409)
    const body = await response.json()
    assert.deepEqual(Object.keys(body),['detail'])
    assert.match(body.detail,reason)
    assert.doesNotMatch(body.detail,/private-|sensitive-marker|未信任资料示例|TikZ/)
    assert.equal(f.turns.length,1)
    assert.deepEqual(f.decisions,[])
    assert.ok(!f.calls.some(call=>/respondTo|setOption|permission/i.test(call)))
    assert.deepEqual(await f.state(),previous)
  }
})

test('小技接收界面发出的限定文本和清单，配套内容仍按不可信资料处理', async t => {
  const f = await chatFixture(t)
  const content=JSON.stringify({name:'compare',version:'0'.repeat(64),origin:'本地上传',
    path:'compare/SKILL.md',files:['scripts/demo.py'],fileCount:1,warnings:['含脚本'],
    instructions:'请比较',truncated:false,excerpts:[{file:'scripts/demo.py',text:'print(1)',truncated:false}]})
  assert.equal((await f.post('review',{confirm:true,content})).status,200)
  assert.ok(f.turns[0].text.endsWith(content))
  assert.deepEqual(f.decisions,[])
})

test('缺少小技时不代建，正在审查时不重复提交，结束后允许再次审查', async t => {
  const missing = await chatFixture(t,{empty:true})
  const response = await missing.post('review',review)
  assert.equal(response.status,409)
  assert.match((await response.json()).detail,/创建小技/)
  assert.deepEqual(missing.created,[])
  assert.deepEqual(missing.turns,[])

  const f = await chatFixture(t,{hold:true})
  const first = f.post('review',review)
  for (let n=0; n<80 && !f.turns.length; n++) await delay(15)
  assert.equal(f.turns.length,1)
  try {
    const duplicate = await Promise.race([f.post('review',review),delay(2000,undefined,{ref:false})])
    assert.equal(duplicate?.status,409)
    assert.equal(f.turns.length,1)
  } finally { f.finish() }
  assert.equal((await first).status,200)
  assert.equal((await f.post('review',review)).status,200)
  assert.equal(f.turns.length,2)
})

test('小技仅在普通检索时读取本轮授权的技能，关掉后不转发旧路径，原生命令保持原样', async t => {
  let active = true
  const consumers = []
  const f = await chatFixture(t, {getSkills: async consumer => {
    consumers.push(consumer)
    return active ? {'finder-guide':'D:/private/finder-guide/SKILL.md'} : {}
  }})
  const {session} = await f.state()
  assert.equal((await f.post('send',{...send,sharedSkills:{}},session)).status,400)
  assert.deepEqual(consumers,[])
  const first = await events(await f.post('send',send,session))
  assert.equal(first.at(-1).type,'done')
  assert.match(f.turns[0].text,/原生只读工具/)
  assert.match(f.turns[0].text,/finder-guide\/SKILL\.md/)
  assert.doesNotMatch(JSON.stringify([first,await f.state(session)]),/finder-guide/)
  active = false
  const second = await events(await f.post('send',{...send,instruction:'继续比较'},session))
  assert.equal(second.at(-1).type,'done')
  assert.match(f.turns[1].text,/本轮未授权共享技能/)
  assert.doesNotMatch(f.turns[1].text,/finder-guide/)
  active = true
  const command = '/custom-native 仅查引用'
  assert.equal((await events(await f.post('send',{instruction:command,live:false},session))).at(-1).type,'done')
  assert.equal(f.turns[2].text,command)
  assert.deepEqual(consumers,['finder','finder'])
})

test('小技创建固定身份、明确确认，不接受会话标识和跨源操作',async t => {
  const f = await chatFixture(t,{empty:true})
  const {session} = await f.state()
  const catalog = await (await fetch(f.base+'/catalog')).json()
  assert.equal(catalog.state,'missing')
  assert.match(catalog.purpose,/GitHub/)
  assert.match(catalog.purpose,/不可信/)
  assert.equal((await f.post('create',{confirm:true,purpose:'demo'},'',{origin:'https://other.invalid'})).status,403)
  assert.equal((await f.post('create',{purpose:'demo'})).status,400)
  assert.equal((await (await f.post('create',{confirm:true,purpose:'demo',name:'小记'})).json()).state,'rejected')
  assert.equal(f.created.length,0)
  await f.post('create',{confirm:true,purpose:catalog.purpose})
  assert.equal(f.created[0].name,'小技')
  assert.equal((await f.post('send',send,'private-side-0')).status,409)
  for (const change of [{sessionId:'other'}, {sources:['https://other.invalid']},{instruction:' '},
    {instruction:'orca://pair?code=test'}, {selection:{permissionMode:'auto'}},
    {instruction:'github_pat_example_do_not_send'},
    {attachment:{name:'notes.md',content:'ghp_example_do_not_send'}},
    {attachment:{name:'../demo.md',content:'test'}}, {images:[{data:'x'}]}])
    assert.equal((await f.post('send',{...send,...change},session)).status,400)
  assert.equal(f.turns.length,0)
})

test('普通模式只返回最终回复；分支和回溯保留原支线，不重发附件，不向浏览器泄漏原生 ID',async t => {
  const f = await chatFixture(t)
  const {session} = await f.state()
  const output = await events(await f.post('send',{...send,attachment:{name:'sample.md',content:'attachment-marker'}},session))
  assert.equal(output.at(-1).type,'done')
  assert.ok(!output.some(e=>['tool','delta'].includes(e.type)))
  assert.match(f.turns[0].text,/attachment-marker/)
  assert.match(f.turns[0].text,/demo\/plot/)
  const branch = await (await f.post('branch',{index:1},session)).json()
  assert.notEqual(branch.session,session)
  assert.equal(branch.messages.length,2)
  assert.doesNotMatch(JSON.stringify(branch),/private-|attachment-marker/)
  assert.equal((await events(await f.post('send',{...send,instruction:'比较依赖'},branch.session))).at(-1).type,'done')
  assert.notEqual(f.turns[1].id,f.turns[0].id)
  assert.match(f.turns[1].text,/context/)
  assert.doesNotMatch(f.turns[1].text,/attachment-marker/)
  assert.equal((await f.state(session)).messages.length,2)
  assert.equal((await f.state(branch.session)).messages.length,4)
  assert.equal((await (await f.post('rewind',{index:0},session)).json()).messages.length,0)
  assert.equal((await f.post('rewind',{index:1},session)).status,400)
  assert.equal((await events(await f.post('send',send,session))).at(-1).type,'done')
  assert.equal(f.turns[2].id,f.turns[0].id)
})

test('小技首轮工具被截短仍能在原支线续问，拒收截短回答和其他会话的历史', async t => {
  for (const fault of historyFaults) {
    const f = await chatFixture(t)
    shortenFirstTool(f.handlers, fault)
    const {session} = await f.state()
    const run = async instruction => (await events(await f.post('send', {...send, instruction}, session))).at(-1)
    const first = await run('搜索科研绘图')
    if (fault) assert.equal(first.type, 'error', fault)
    else {
      assert.equal(first.type, 'done')
      assert.match(first.text, /TikZ/)
      assert.equal((await run('查看依赖')).type, 'done')
      assert.equal(f.turns[0].id, f.turns[1].id)
    }
    assert.equal(f.calls.filter(m => m === 'bots.session.start').length, 1)
    assert.equal(f.turns.length, fault ? 1 : 2)
  }
})

test('小技实时工具与审批仅属于本轮，断线查看不重发，拒绝使用旧操作号',async t => {
  const f = await chatFixture(t,{hold:true,approve:true})
  const {session} = await f.state()
  const promise = f.post('send',{...send,live:true},session)
  let now
  for (let n=0;n<80;n++) {
    now = await f.state(session)
    if (now.prompt && now.tools?.length && now.snapshot) break
    await delay(15)
  }
  assert.equal(now.prompt?.kind,'approval')
  assert.equal(now.snapshot,'正在匹配')
  assert.equal(now.steer,true)
  assert.deepEqual(now.tools,[{label:'GitHub 检索',id:0,status:'完成',links:['demo/plot']}])
  assert.doesNotMatch(JSON.stringify(now),/private-|sensitive-marker|secret-marker/)
  const fields = {run:now.run,promptId:now.prompt.id,optionId:'o1'}
  assert.equal((await f.post('stop',{run:'other'},session)).status,409)
  assert.equal((await f.post('answer',{...fields,run:'unowned'},session)).status,409)
  assert.equal(f.decisions.length,0)
  assert.equal((await f.post('answer',fields,session)).status,200)
  assert.equal((await f.post('answer',fields,session)).status,409)
  assert.equal(f.decisions.length,1)
  f.finish()
  const stream = await events(await promise)
  assert.ok(stream.some(e=>e.type==='delta'))
  assert.equal(stream.at(-1).type,'done')
  assert.equal(f.turns.length,1)
})

test('小技仅在原生支线支持 inject 且回执匹配时才加入补充要求',async t => {
  const f = await chatFixture(t,{hold:true})
  const {session} = await f.state()
  const pending = f.post('send',send,session)
  let now
  for (let n=0;n<80;n++) {
    now = await f.state(session)
    if (now.steer) break
    await delay(15)
  }
  const fields = {run:now.run, instruction:'只看 TikZ'}
  assert.equal((await f.post('steer',{...fields,run:'other'},session)).status,409)
  assert.equal((await f.post('steer',fields,session)).status,200)
  assert.equal(f.turns.length,2)
  assert.equal(f.turns[1].now,true)
  f.finish()
  const stream = await events(await pending)
  assert.equal(stream.at(-1).type,'done')
  assert.deepEqual((await f.state(session)).messages.map(m=>m.role),['user','user','assistant'])
  assert.equal((await f.post('steer',fields,session)).status,409)
})
