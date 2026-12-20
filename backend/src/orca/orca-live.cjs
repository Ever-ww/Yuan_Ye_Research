'use strict'

// The local CLI socket only supports unary RPCs. Use the installed Orca
// client's framing, authentication and response validation on a dedicated
// loopback WebSocket. No access to the embedded browser's session.
const { randomUUID } = require('node:crypto')
const { createRequire } = require('node:module')
const { join } = require('node:path')

const endpoint = 'ws://127.0.0.1:6768'
const validId = id => typeof id === 'string' && /^[\w-]{1,256}$/.test(id)

function loadProtocol(cli) {
  const fromOrca = createRequire(join(cli, 'runtime/client.js'))
  const shared = name => fromOrca('../../shared/remote-runtime/' + name + '.js')
  const { remoteRuntimeClientCapabilities } = shared('remote-runtime-client-capabilities')
  const { createRemoteRuntimeClientHandshake } = shared('remote-runtime-client-framing')
  const { serializeRemoteRuntimeRpcRequest, REMOTE_RUNTIME_MAX_WEBSOCKET_FRAME_BYTES } = shared('remote-runtime-memory-limits')
  const { pairedRuntimeConnectionFromOffer, pairedRuntimeConnectionToken } = shared('pairing/paired-runtime-connection')
  return {
    WebSocket: fromOrca('ws'),
    Router: shared('requests/remote-runtime-request-response-router').RemoteRuntimeRequestResponseRouter,
    readFrame: shared('remote-runtime-sealed-frame').readSealedFrame,
    parse: shared('pairing/pairing').parsePairingCode,
    connection: pairedRuntimeConnectionFromOffer,
    maxPayload: REMOTE_RUNTIME_MAX_WEBSOCKET_FRAME_BYTES,
    capabilities: remoteRuntimeClientCapabilities([
      'agent-session.structured.v1', 'agent-session.structured.claude.v1',
      'agent-session.structured.registered-agents.v1', 'agent-session.structured.pi-dialogs.v1',
      'agent-session.turn-item.v1', 'agent-session.snapshot-catch-up.v1', 'agent-session.current-requests.v1',
    ]),
    handshake: key => createRemoteRuntimeClientHandshake(key, { probeV2: true }),
    request: (live, requestId, method, params) => serializeRemoteRuntimeRpcRequest({
      requestId, method, params, deviceToken: pairedRuntimeConnectionToken(live),
    }),
  }
}

// Keep each in-memory connection scoped to one request. Creation is only
// available to the interactive form, never a subscription or an Agent chat.
async function exchange(api, live, { sessionId, accept, signal, creation }) {
  if (live?.endpoint !== endpoint || !validId(live.pairedDeviceId) || !live.runtimeId) throw Error('endpoint')
  if (signal?.aborted) return
  const handshake = api.handshake(live.hostPublicKeyB64)
  if (handshake.framing !== 'v2') throw Error('framing')
  const requestId = randomUUID()
  const request = creation ? api.request(live, requestId, 'bots.create', creation) : sessionId
    ? api.request(live, requestId, 'agentSession.subscribe', {
      sessionId, capabilities: { textAppend: 1, liveTextViewer: { id: randomUUID(), seq: 1, shown: true } },
    })
    : api.request(live, requestId, 'status.get', { probe: true })

  return new Promise((resolve, reject) => {
    let closed = false
    const socket = new api.WebSocket(endpoint, {
      maxPayload: api.maxPayload, perMessageDeflate: false, followRedirects: false, handshakeTimeout: 4000,
    })
    const stop = () => finish(true)
    const fail = () => finish(false)
    const timer = setTimeout(fail, creation ? 15000 : 6000)
    function finish(ok, result) {
      if (closed) return
      closed = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      // This socket owns exactly one subscription. A session-wide unsubscribe
      // would also affect the user's own Orca windows.
      socket.terminate()
      if (ok) resolve(result)
      else reject(Error('live'))
    }
    socket.on('error', fail)
    socket.once('close', fail)
    signal?.addEventListener('abort', stop, { once: true })
    const send = frame => {
      if (closed) return
      try { socket.send(frame) } catch { fail() }
    }
    try {
      let submitted = false
      const router = new api.Router({
        handshake, requestId, statusRequestId: null, isSettled: () => closed,
        sealAuth: () => handshake.sealAuth(live.credential, { clientCapabilities: api.capabilities }),
        send, sendRequestedRpc() {
          if (submitted) return
          submitted = true
          send(handshake.channel.sealText(request))
        },
        refreshTimeout: () => {}, finishError: fail,
        finishResponse(frame) {
          if (closed) return
          if (frame._meta?.runtimeId !== live.runtimeId) return fail()
          if (creation) {
            if (!frame.ok) return finish(true, 'rejected')
            const bot = frame.result?.bot
            return bot?.name === creation.name && bot.id ? finish(true, 'created') : fail()
          }
          if (!frame.ok) return fail()
          if (!sessionId) return finish(frame.result?.runtimeId === live.runtimeId)
          const event = frame.result
          if (event?.type === 'end') return fail()
          if (event?.sessionId !== sessionId) return
          if (event.type === 'snapshot' || event.type === 'reset') clearTimeout(timer)
          accept(event)
        },
      })
      socket.once('open', () => {
        try { send(handshake.helloText()) } catch { fail() }
      })
      socket.on('message', (data, binary) => {
        if (closed) return
        try { router.handleFrame(api.readFrame(data, binary)) } catch { fail() }
      })
    } catch { fail() }
  })
}

function listen(api, live, sessionId, accept, signal) {
  return exchange(api, live, { sessionId, accept, signal })
}

async function disconnect(call, live) {
  if (live?.endpoint !== endpoint || !validId(live.pairedDeviceId)) throw Error('device')
  const { status } = await call('pairing.revokeDevice', { deviceId: live.pairedDeviceId })
  if (!['revoked', 'not_found'].includes(status)) throw Error('revoke')
  return { disconnected: true }
}

// Called only after an explicit connection action. Rotate the pending link
// so we never adopt or revoke a device already used by a different client.
async function connect(call, api) {
  const { runtimeId } = await call('status.get', { probe: true })
  if (!runtimeId) throw Error('runtime')
  const offer = await call('pairing.createOffer', {
    scope: 'runtime', address: '127.0.0.1', relay: false, rotate: true, grantDesktopControl: false,
  }, { preflightRuntimeId: runtimeId })
  if (!offer.available || offer.scope !== 'runtime' || !validId(offer.deviceId)) throw Error('offer')
  try {
    const parsed = api.parse(offer.pairingUrl)
    if (offer.endpoint !== endpoint || parsed?.endpoint !== endpoint || parsed.scope !== 'runtime' ||
        parsed.pairedDeviceId !== offer.deviceId) throw Error('offer')
    const live = { ...api.connection(parsed), runtimeId }
    await listen(api, live)
    return { live }
  } catch (error) {
    const device = { endpoint, pairedDeviceId: offer.deviceId }
    try { await disconnect(call, device) }
    catch {
      // Keep only enough information for a user-requested cleanup retry.
      return { pendingDisconnect: device }
    }
    throw error
  }
}

// This client exists only for one explicit connect-and-create action. No
// caller supplied address, credentials, method, project or chat are accepted.
async function createOnce(call, api, creation, expectedName) {
  if (typeof expectedName !== 'string' || !expectedName.trim() || creation?.name !== expectedName) throw Error('name')
  const { live, pendingDisconnect } = await connect(call, api)
  if (!live) return { state: 'unavailable', pendingDisconnect }
  const result = { state: 'unknown' }
  try {
    result.state = await exchange(api, live, { creation })
  } catch { /* A lost receipt is not grounds to send another creation request. */ }
  finally {
    try { await disconnect(call, live) }
    catch { result.pendingDisconnect = { endpoint, pairedDeviceId: live.pairedDeviceId } }
  }
  return result
}

module.exports = { loadProtocol, connect, disconnect, listen, createOnce }
