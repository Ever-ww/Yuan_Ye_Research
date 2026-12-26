import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { validateImages } from '../../backend/src/orca/orca-images.cjs'
import { readTurn } from '../../backend/src/orca/orca-journal.cjs'
import { PromptCards } from '../../backend/src/orca/orca-prompts.cjs'
import { submitSwitch, recoverSwitch, reconcileSwitch } from '../../backend/src/orca/orca-switch.cjs'

const png = { name: '验证图.png', mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRz0AAAAASUVORK5CYII=' }
const sample = length => ({ ...png, data: Buffer.alloc(length, Buffer.from(png.data, 'base64')).toString('base64') })
const id = 'chat-for-image'
const hash = text => createHash('sha256').update(text).digest('hex')
const fingerprint = fields => hash(JSON.stringify(fields))
const prompt = '请检查图例。'
const operation = '1700000000000-operation'
const answer = '图例与坐标轴一致。'

function fixture() {
  const calls = [], records = [], sent = [], deltas = [], uploads = []
  const before = { sessionId: id, epoch: 'same-chat', fence: 2, items: [], submissions: [] }
  const scope = { kind: 'turn', turnItemId: 'turn' }
  const userItemId = 'orca:' + operation
  const page = { ...before, items: [
    { itemId: userItemId, turnScope: scope, sequence: 1 },
    { itemId: 'reply', turnScope: scope, sequence: 2, body: {
      kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: answer }],
    } },
  ], latestTurn: { itemId: 'turn', turn: { state: 'completed', turnId: 'turn-id', outcome: 'success', userItemId } } }
  const controller = new AbortController()
  const input = { id, prompt, images: [png], sameAgent: true, selection: { agent: 'codex' },
    checkpoint: record => records.push(record), signal: controller.signal, emit: text => deltas.push(text) }
  const entries = () => [
    { kind: 'message', role: 'user', text: prompt + '\n[image]'.repeat(input.images.length) },
    { kind: 'message', role: 'assistant', text: answer },
  ]
  const handlers = {
    'status.get': () => ({ capabilities: ['agent-session.attachments.v1'] }),
    'agentSession.history': () => ({ ok: true, page: sent.length ? page : before }),
    'agentSessionAttachment.uploadStart': args => {
      assert.equal(args.sessionId, id)
      const uploadId = 'upload-' + uploads.length
      uploads.push({ ...args, uploadId, bytes: Buffer.alloc(0) })
      return { uploadId }
    },
    'agentSessionAttachment.uploadAppend': ({ uploadId, offset, contentBase64 }) => {
      const file = uploads.at(-1)
      assert.equal(uploadId, file.uploadId)
      assert.equal(offset, file.bytes.length)
      assert.ok(contentBase64.length <= 512 * 1024)
      file.bytes = Buffer.concat([file.bytes, Buffer.from(contentBase64, 'base64')])
      return { receivedBytes: file.bytes.length }
    },
    'agentSessionAttachment.uploadCommit': ({ uploadId }) => {
      const file = uploads.at(-1)
      assert.equal(uploadId, file.uploadId)
      assert.equal(file.byteLength, file.bytes.length)
      return { path: join(tmpdir(), 'agent-session-attachments', uploadId, file.name),
        name: file.name, byteLength: file.bytes.length }
    },
    'agentSessionAttachment.uploadAbort': () => ({ ok: true }),
    'agentSession.send': args => {
      sent.push(args)
      const { body, targetSelection } = args
      page.items[0].body = structuredClone(body)
      page.submissions = [{ clientMessageId: operation, targetSelection, dispatchState: 'accepted',
        payloadFingerprint: fingerprint({ body }) }]
      return { ok: true, value: { clientMessageId: operation } }
    },
    'agentSession.options': () => ({ current: input.selection }),
    'agentSession.cancel': () => ({ ok: true }),
    'agent.read': () => ({ orcaSessionId: id, agent: input.selection.agent, entries: entries() }),
  }
  const transport = {
    projectTurn: true,
    optionEnvelope(sessionId, expectedRuntimeFence, fields) {
      return { sessionId, expectedRuntimeFence, clientOperationId: operation, payloadFingerprint: fingerprint(fields) }
    },
    async call(method, args) {
      calls.push([method, args])
      return handlers[method](args)
    },
  }
  return { calls, records, sent, uploads, before, page, controller, input, transport, handlers, entries, deltas }
}

test('图像白名单校验真实类型、规范 Base64、文件名、数量和合计大小，拒绝路径注入', () => {
  assert.deepEqual(validateImages(), [])
  assert.deepEqual(validateImages([]), [])
  const picture = (mimeType, data) => ({ name: '图', mimeType, data })
  const formats = [png,
    picture('image/gif', 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='),
    picture('image/jpeg', '/9j/4AAQSkZJRgABAQEAYA=='),
    picture('image/webp', 'UklGRiIAAABXRUJQVlA4IBYAAAA=')]
  assert.deepEqual(validateImages(formats), formats)
  const max = sample(4 * 1024 * 1024)
  assert.equal(validateImages([max]).length, 1)
  for (const invalid of [null, 0, {}, [null], [max, png], [...formats, png],
    [{ ...png, data: png.data + '\n' }], [{ ...png, path: 'local.png' }], [{ ...png, name: '../test.png' }],
    [{ ...png, mimeType: 'image/gif' }], [{ ...png, mimeType: 'image/svg+xml' }],
    [{ ...png, data: 'data:image/png;base64,' + png.data }], [{ ...png, data: 'AAAA' }]])
    assert.throws(() => validateImages(invalid), { message: 'images' })
})

test('同 Harness 用当前聊天上传分片并提交真实图片块，回执不持久化文件名、路径或内容', async () => {
  const { input, transport, sent, uploads, calls, records, entries } = fixture()
  input.images = [sample(390 * 1024 + 2), png]
  const result = await submitSwitch(transport, input)
  assert.equal(result.text, answer)
  assert.equal(result.paperChat.lastTurn, fingerprint([entries()[0].text, answer]))
  assert.equal(calls.filter(([method]) => method.endsWith('uploadAppend')).length, 3)
  assert.equal(sent.length, 1)
  assert.ok(!Object.hasOwn(sent[0], 'targetSelection'))
  assert.equal(sent[0].envelope.payloadFingerprint, fingerprint({ body: sent[0].body }))
  assert.deepEqual(sent[0].body.blocks, [{ type: 'text', text: prompt }, ...uploads.map(({ uploadId, name }) =>
    ({ type: 'image-ref', path: join(tmpdir(), 'agent-session-attachments', uploadId, name) }))])
  assert.deepEqual(uploads.map(file => file.bytes.toString('base64')), input.images.map(image => image.data))
  assert.equal(records[0].promptHash, hash(entries()[0].text))
  assert.match(records[0].requestId, /^switch:.+:img2:[0-9a-f]{64}$/)
  assert.ok(!JSON.stringify(records).includes(png.name))
  assert.ok(!JSON.stringify(records).includes(png.data))
  assert.ok(!JSON.stringify(records).includes('agent-session-attachments'))
})

test('切换 Harness 并附图的确认丢失后只核对这一轮的原始图片，不自动重发', async () => {
  const { input, transport, page, handlers, records, sent, entries } = fixture()
  input.sameAgent = false
  input.selection = { agent: 'claude', model: 'demo' }
  handlers['status.get'] = () => ({ capabilities: ['agent-session.attachments.v1', 'agent-session.switch-provider.v2'] })
  const send = handlers['agentSession.send']
  handlers['agentSession.send'] = fields => { send(fields); throw Error('lost') }
  await assert.rejects(submitSwitch(transport, input), { message: 'send' })
  assert.deepEqual(sent[0].targetSelection, { agent: 'claude', options: { model: 'demo' } })
  const recovered = await reconcileSwitch(transport, records[0], () => {})
  assert.equal(recovered.lastTurn, fingerprint([entries()[0].text, answer]))
  page.items[0].body.blocks[1].path += '-substituted'
  page.submissions[0].payloadFingerprint = fingerprint({ body: page.items[0].body })
  await assert.rejects(recoverSwitch(transport, records[0], entries()[0].text), { message: 'context' })
  assert.equal(sent.length, 1)
})

test('上传错误、中止、路径不匹配、能力缺失及上传期间对话变化，均不发送或降级成文字', async () => {
  for (const reason of ['corrupt', 'cancel', 'failed', 'moved', 'unsupported', 'image_model']) {
    const { input, handlers, transport, controller, before, calls, records, sent } = fixture()
    const append = handlers['agentSessionAttachment.uploadAppend']
    if (reason === 'unsupported') handlers['status.get'] = () => ({ capabilities: [] })
    if (reason === 'image_model') handlers['agentSession.options'] = () => ({ acceptsImages: false })
    if (reason === 'corrupt') handlers['agentSessionAttachment.uploadCommit'] = () =>
      ({ path: join(tmpdir(), png.name), name: png.name, byteLength: Buffer.byteLength(png.data, 'base64') })
    handlers['agentSessionAttachment.uploadAppend'] = args => {
      if (reason === 'cancel') controller.abort()
      if (reason === 'failed') return { receivedBytes: -1 }
      if (reason === 'moved') handlers['agentSession.history'] = () => ({ ok: true, page: { ...before, fence: 17 } })
      return append(args)
    }
    await assert.rejects(submitSwitch(transport, input), /upload|aborted|context|unsupported|image_model/)
    if (reason === 'image_model') assert.ok(!calls.some(([m]) => m.endsWith('uploadStart')))
    assert.equal(calls.some(([m]) => m.endsWith('uploadAbort')), ['cancel', 'failed', 'corrupt'].includes(reason))
    assert.equal(sent.length, 0)
    assert.equal(records.length, 0)
  }
})

test('原生流式回答、审批和中断必须绑定同一张图片与发起人', async () => {
  for (const swapped of [false, true]) {
    const { input, transport, page, handlers, calls, controller, deltas } = fixture()
    const cards = new PromptCards(transport, '', id, input.signal, () => {}, async () => {})
    input.control = { prompts: cards, close() {} }
    input.live = true
    const send = handlers['agentSession.send']
    handlers['agentSession.send'] = fields => {
      const result = send(fields)
      const turnScope = page.items[0].turnScope
      page.latestTurn.turn.state = 'running'
      delete page.latestTurn.turn.outcome
      page.actionablePromptIds = ['approval']
      page.items.push({ itemId: 'approval', sequence: 3, turnScope, revision: 1,
        body: { kind: 'approval', resolution: { state: 'pending' }, title: '读取论文',
          options: [{ id: 'yes', label: '允许一次', intent: 'allow_once' }] } })
      if (swapped) page.items[0].body.blocks[1].path += 'other'
      return result
    }
    transport.subscribe = (_live, sessionId, accept) => accept({ sessionId, type: 'snapshot', page })
    input.blocked = async (reason, page) => {
      await cards.observe(reason, page)
      controller.abort()
    }
    await assert.rejects(submitSwitch(transport, input), /pending/)
    assert.equal(cards.active?.prompt?.title, swapped ? undefined : '读取论文')
    assert.deepEqual(deltas, swapped ? [] : [answer])
    assert.equal(calls.some(([method]) => method === 'agentSession.cancel'), !swapped)
  }
})

test('长工具记录通过图片占位符与原生 agent.read 一致，混入 URL 则拒绝', async () => {
  const { input, transport, page, entries } = fixture()
  await submitSwitch(transport, input)
  const read = () => readTurn((method, params) => method === 'agent.read'
    ? { orcaSessionId: id, source: 'chat', kind: 'chat', limited: true, entries: entries() }
    : transport.call(method, params), id)
  assert.deepEqual((await read()).entries.map(e => e.text), entries().map(e => e.text))
  page.items[0].body.blocks[1] = { type: 'image-ref', url: 'https://example.org/not-this-image' }
  await assert.rejects(read(), /reply/)
})
