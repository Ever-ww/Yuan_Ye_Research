import { lstat } from 'node:fs/promises'
import { win32 } from 'node:path'
import { loadAgentCache, saveAgentCache } from './agent-cache.mjs'
import { agentContext, findAgent } from './agent-diagnostics.mjs'
import { probeAgent } from './agent-probe.mjs'
import { catalog } from './agent-registry.mjs'

function stamp(agent, info) {
  return [agent.args.join(' '), info.dev, info.ino, info.size, info.ctimeMs, info.mtimeMs].join(':')
}

function key(dir) {
  return win32.normalize(dir.trim().replace(/^"(.*)"$/, '$1')).replace(/\\$/, '').toLowerCase()
}

// Keep inherited entries (including paths YY never probes) in their original
// relative order. An explicit user choice takes precedence over auto-discovery.
export function mergeAgentPath(original, results) {
  if (!results.length) return original
  const inherited = original ? original.split(';') : []
  const seen = new Set()
  // A directory may supply several commands. Keep the original precedence
  // across matching PATH directories, independent of registry / probe order.
  const order = new Map()
  for (const dir of inherited) {
    if (!order.has(key(dir))) order.set(key(dir), order.size)
  }
  const rank = dir => order.get(key(dir)) ?? order.size
  const entries = [
    ...results.filter(x => x.override).map(x => win32.dirname(x.file)),
    ...results.filter(x => !x.override).map(x => win32.dirname(x.file)).sort((a, b) => rank(a) - rank(b)),
    ...inherited,
  ]
  const value = entries.filter(dir => {
    const normalized = key(dir)
    if (seen.has(normalized)) return false
    seen.add(normalized)
    return true
  }).join(';')
  return value.length < 32767 ? value : original
}

// Filesystem lookups run in parallel. Limit actual CLI processes, since many
// shims load another runtime and can otherwise occupy gigabytes on startup.
function limitProbes(probe, signal) {
  const waiters = []
  let free = 3
  return async (...args) => {
    if (free > 0) free--
    else await new Promise(resolve => waiters.push(resolve))
    try {
      return !signal.aborted && await probe(...args)
    } finally {
      if (waiters.length) waiters.shift()()
      else free++
    }
  }
}

async function resolveAgent(agent, context, cache, probe, signal) {
  const files = []
  const accept = async (file, info, source, id) => {
    const cached = cache[id]
    if (signal.aborted || !info.size) return false
    const identity = stamp(agent, info)
    // DeepSeek's TUI is only a launcher. Verify the companion CLI instead.
    if (!(agent.launcherOnly && agent.id === id) && (file !== cached?.file || identity !== cached.stamp)) {
      if (!await probe(file, agent.args, { env: context.env, signal })) return false
      // A package update may have replaced the file while --version ran.
      const after = await lstat(file)
      if (!after.isFile() || identity !== stamp(agent, after)) return false
    }
    if (signal.aborted) return false
    files.push({ id, file, stamp: identity, override: source === 'override' })
    return true
  }
  const result = await findAgent(agent, context, { accept, preferred: cache, signal })
  if (result.status === 'found') return files
}

// Each owner starts once. A slow or broken CLI must never discard other
// successful checks, or hold up the independent signature check indefinitely.
export async function agentLaunchPath({
  env = process.env, registry = catalog, probe = probeAgent, signal, budgetMs = 6500,
} = {}) {
  const original = env.PATH ?? env.Path ?? ''
  if (process.platform !== 'win32' || signal?.aborted) return original
  const deadline = AbortSignal.timeout(budgetMs)
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline
  const found = new Map()
  const interrupted = new Promise(resolve => stop.addEventListener('abort', () => resolve(null), { once: true }))
  const ready = Promise.all([agentContext({ env }), loadAgentCache(env.LOCALAPPDATA)]).catch(() => null)
  const inputs = await Promise.race([ready, interrupted])
  if (!inputs || stop.aborted) return original
  const [context, cache] = inputs
  const limited = limitProbes(probe, stop)
  const discover = async () => {
    await Promise.allSettled(registry.map(async agent => {
      const item = await resolveAgent(agent, context, cache, limited, stop)
      if (item && !stop.aborted) found.set(agent.id, item)
    }))
  }
  await Promise.race([discover(), interrupted])
  if (signal?.aborted) return original
  const files = registry.flatMap(agent => found.get(agent.id) ?? [])
  const records = Object.fromEntries(files.map(({ id, file, stamp }) => [id, { file, stamp }]))
  if (JSON.stringify(cache) !== JSON.stringify(records)) {
    // Even if a peer exceeded the budget, retain completed probes. The
    // detached owner can finish writing while the signed program starts.
    await Promise.race([saveAgentCache(env.LOCALAPPDATA, records), interrupted])
  }
  return mergeAgentPath(original, files)
}
