import { execFile } from 'node:child_process'
import { basename, isAbsolute, join } from 'node:path'
import { localNoteBot } from './agent-orca.mjs'
import { diagnose } from '../yy/diagnostics.mjs'

const name = 'yy-note'
const conflict = {
  state: 'conflict',
  hint: 'Orca 已有其他同名工具。请先在小记的工具设置中核对 yy-note，YY 会保留原配置。',
}

function serverConfig(python, port) {
  if (!isAbsolute(python) || !Number.isInteger(port) || port < 1 || port > 65535) throw Error('unavailable')
  return {
    name, command: python, env: [],
    args: basename(python) === 'yy-note.exe' ? ['--mcp', String(port)]
      : ['-I', '-S', '-B', '-X', 'utf8', join(import.meta.dirname, 'xiaoji_mcp.py'), String(port)],
  }
}

// Exercise the same executable, MCP handshake and Note health check as the
// native Bot. Never read a user's note to check the connection.
async function probe({ command, args }) {
  const request = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'YY-Research', version: '1' } } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'health_check', arguments: {} } },
  ].map(row => JSON.stringify({ jsonrpc: '2.0', ...row })).join('\n') + '\n'
  const output = await new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      windowsHide: true, timeout: 10000, maxBuffer: 256 * 1024,
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
    }, (error, stdout) => error ? reject(error) : resolve(stdout))
    child.stdin.on('error', reject)
    child.stdin.end(request)
  })
  const [init, list, check] = output.trim().split(/\r?\n/).map(line => JSON.parse(line))
  if (init?.result?.serverInfo?.name !== 'notediscovery-mcp' ||
      !['search_notes', 'get_note', 'get_backlinks'].every(tool => list?.result?.tools?.some(t => t.name === tool)) ||
      check?.result?.isError || check?.result?.content?.[0]?.text !== 'NoteDiscovery OK') throw Error('probe')
}

async function inspect(call, botId, config) {
  const { own, inherited } = await call('bots.tools.list', { botId })
  if (!Array.isArray(own) || !Array.isArray(inherited)) throw Error('unavailable')
  if (inherited.some(t => t.name.toLowerCase() === name)) return conflict
  const matches = own.filter(t => t.name.toLowerCase() === name)
  if (!matches.length) return { state: 'disconnected' }
  if (matches.length !== 1 || matches[0].name !== name || matches[0].remote !== false) return conflict
  const { server } = await call('bots.tools.details', { botId, name })
  if (server?.name !== name || server.command !== config.command || server.env?.length !== 0 ||
      JSON.stringify(server.args) !== JSON.stringify(config.args)) return conflict
  return { state: 'connected' }
}

// Only the fixed local Bot's own tool list is touched. No host MCP setting,
// per-harness dotfile, pairing link or service credential is involved.
export async function noteMcp({ getTransport, python, getPort }, action = 'status') {
  let attempted = false
  try {
    const config = serverConfig(python, await getPort())
    const transport = await getTransport()
    const { id: botId } = await localNoteBot(transport)
    const { call } = transport
    const before = await inspect(call, botId, config)
    if (before.state === 'conflict') {
      diagnose('note', 'mcp.conflict', { action }, 'warn')
      return before
    }
    if (action === 'connect' || (action === 'status' && before.state === 'connected')) {
      try { await probe(config) }
      catch (error) {
        diagnose('note', 'mcp.probe.error', { action, error }, 'warn')
        return { state: before.state, hint: 'Note MCP 启动或健康检查失败。请检查 Note 服务和 Python 环境。' }
      }
    }
    if (action === 'status' || (action === 'connect' && before.state === 'connected') ||
        (action === 'disconnect' && before.state === 'disconnected')) return before

    // A timeout can also mean Orca applied the request but lost its reply.
    // Reconcile by reading the original Bot once, never replay a mutation.
    attempted = true
    try {
      if (action === 'connect') await call('bots.tools.add', { botId, config }, { timeoutMs: 20000 })
      else if (action === 'disconnect') await call('bots.tools.remove', { botId, name })
    } catch (error) { diagnose('note', 'mcp.unconfirmed', { action, error }, 'warn') }
    const after = await inspect(call, botId, config)
    diagnose('note', 'mcp.change', { action, ok: after.state === (action === 'connect' ? 'connected' : 'disconnected') })
    if (after.state !== before.state) return after
    return { ...after, hint: 'Orca 未确认更改。请重新检测小记的工具设置。' }
  } catch (error) {
    diagnose('note', 'mcp.error', { action, error, dispatched: attempted }, 'warn')
    return { state: 'unavailable', hint: attempted
      ? '连接变更结果暂时无法确认，请重新检测。'
      : '无法核对小记的 MCP 工具，请检查本机 Orca 和小记。' }
  }
}
