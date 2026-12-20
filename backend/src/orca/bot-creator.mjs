import { createRequire } from 'node:module'

const { connection, createBot } = createRequire(import.meta.url)('./bot.cjs')

const allowed = new Set(['confirm', 'purpose', 'agent', 'model', 'effort', 'permissionMode'])
const token = value => typeof value === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(value)
const printable = (value, length) => typeof value === 'string' && value.length > 0 && value.length <= length &&
  value === value.trim() && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value)

function formFields(body) {
  if (body?.confirm !== true || Object.keys(body).some(key => !allowed.has(key))) return
  const { purpose, agent, model, effort, permissionMode } = body
  if (typeof purpose !== 'string' || !purpose.trim() || purpose.length > 1000 ||
      !purpose.isWellFormed() || purpose.includes('\0')) return
  if (agent !== undefined && !token(agent)) return
  if (model !== undefined && !printable(model, 512)) return
  if (effort !== undefined && !printable(effort, 128)) return
  if (permissionMode !== undefined && !token(permissionMode)) return
  return { purpose: purpose.trim(), agent, model, effort, permissionMode }
}

// The shared one-shot creator revokes its own temporary connection. If that
// fails, keep only its device reference in memory for an explicit cleanup.
export function botCreator(name, getTransport) {
  const lifetime = new AbortController()
  let task, revoking, pendingDevice, uncertain = false
  const pending = () => !!pendingDevice
  const outcome = state => ({ state, pendingDisconnect: pending() })

  async function options() {
    try {
      const { agents, defaultAgent } = await (await getTransport()).creationOptions()
      return {
        defaultAgent, pendingDisconnect: pending(),
        agents: agents.map(({ id, permissions, models }) => ({
          id, permissions,
          models: models.map(({ id, label, efforts }) => ({
            id, label, efforts: efforts.map(({ id, label }) => ({ id, label })),
          })),
        })),
      }
    } catch {
      return { agents: [], defaultAgent: '', pendingDisconnect: pending() }
    }
  }

  async function once(fields) {
    try {
      const transport = await getTransport()
      // A lost acknowledgement is never a reason to issue a second creation.
      // Reconcile only by looking for the original local Bot, across all tabs.
      if (uncertain) {
        const { bots } = await transport.call('bots.list')
        if (!bots.some(bot => bot.hostId === 'local' && bot.name === name)) return outcome('unknown')
        uncertain = false
        return outcome('existing')
      }
      const result = await createBot({
        call: (...args) => transport.call(...args),
        creationOptions: () => transport.creationOptions(),
        createBot(creation) {
          uncertain = true
          return transport.createBot(creation)
        },
      }, { confirm: true, fields }, name, lifetime.signal)
      const device = result?.pendingDisconnect
      if (device?.endpoint === 'ws://127.0.0.1:6768' && typeof device.pairedDeviceId === 'string' &&
          /^[\w-]{1,256}$/.test(device.pairedDeviceId)) {
        pendingDevice = { endpoint: device.endpoint, pairedDeviceId: device.pairedDeviceId }
      }
      if (['created', 'existing', 'rejected', 'unavailable'].includes(result?.state)) {
        uncertain = false
        return outcome(result.state)
      }
      return outcome('unknown')
    } catch {
      return outcome(uncertain ? 'unknown' : 'unavailable')
    }
  }

  async function create(body) {
    const fields = formFields(body)
    if (!fields) return outcome('rejected')
    if (lifetime.signal.aborted || pending() || task || revoking) return outcome('unavailable')
    task = once(fields).finally(() => { task = undefined })
    return task
  }

  async function revoke() {
    try {
      const result = await connection(await getTransport(), { op: 'disconnect', live: pendingDevice })
      if (result?.disconnected === true) pendingDevice = undefined
    } catch { /* Keep the same device for user-initiated cleanup. */ }
    return { pendingDisconnect: pending() }
  }

  async function disconnect() {
    if (task) await task
    if (!pending()) return { pendingDisconnect: false }
    revoking ??= revoke().finally(() => { revoking = undefined })
    return revoking
  }

  async function shutdown() {
    lifetime.abort()
    if ((await disconnect()).pendingDisconnect) throw Error('未能撤销创建' + name + '时的临时配对。')
  }

  return { options, create, disconnect, pending, shutdown }
}
