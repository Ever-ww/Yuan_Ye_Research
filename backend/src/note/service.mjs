import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPythonService, launchPythonWorker } from '../python-proxy.mjs'
import { notePath, skillPaths } from '../skill-paths.mjs'
import { diagnose, traceHeaders } from '../yy/diagnostics.mjs'
import { watchPaperNotes } from './paper-presence.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const portable = join(root, 'runtime', 'yy-note')
const frozen = existsSync(join(root, 'runtime', 'node.exe'))
const python = frozen ? join(portable, 'yy-note.exe')
  : join(root, '.venv-note', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
const readNotes = /^\/api\/note\/read-notes\/([a-f0-9]{32})$/

// Only project a single paper's annotations onto YY's origin. The standalone
// editor retains its own origin, credentials and remaining API surface.
async function paperNotes(req, res, worker, paper) {
  function reply(status, data) {
    if (res.destroyed) return
    res.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store',
      'x-content-type-options':'nosniff','cross-origin-resource-policy':'same-origin'})
    res.end(JSON.stringify(data))
  }
  const fail = (status, detail) => reply(status, {detail})
  if (!['GET','POST','DELETE'].includes(req.method)) return fail(405, '仅支持查看、保存和删除笔记。')
  if (req.url.includes('?')) return fail(400, '笔记地址无效。')
  try {
    const { port } = await worker.ready
    const origin = 'http://127.0.0.1:' + port
    let body
    if (req.method !== 'GET') {
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return fail(415, '请提交 JSON 笔记。')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      body = Buffer.concat(chunks)
    }
    const upstream = await fetch(origin + '/api/plugins/research_notes/read-notes/' + paper, {
      method: req.method, headers: { origin, 'content-type':'application/json', ...traceHeaders() },
      redirect: 'error', signal: AbortSignal.timeout(20000), body,
    })
    if ([401,403].includes(upstream.status)) return fail(upstream.status,'请检查 Note 的访问权限。')
    if (upstream.status === 404) return fail(503, '请检查 Note 科研笔记插件是否已启用并更新。')
    const result = await upstream.json()
    if (!upstream.ok) return fail(upstream.status,typeof result?.detail === 'string' ? result.detail : '请检查笔记、选区和长度。')
    reply(upstream.status,result)
  } catch (error) {
    diagnose('note', 'read_notes.proxy.error', { error }, 'error')
    fail(502,'暂时无法连接 Note，请重新核对笔记。')
  }
}

function startNote(name, startupError, data) {
  const assets = frozen ? join(portable, '_internal') : import.meta.dirname
  if (!existsSync(python) || !existsSync(join(assets, 'frontend/vendor/MANIFEST.json'))) {
    diagnose('note', existsSync(python) ? 'worker.assets.missing' : 'worker.runtime.missing', { frozen }, 'error')
    throw new Error(startupError)
  }
  // NoteDiscovery has its own configuration, plugins and data. No provider keys or Orca settings.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|WINDIR|PATH|PATHEXT|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|LANG|LC_ALL|YY_NOTE_PORT|YY_LOG_DIR|YY_LOG_LEVEL)$/i.test(key)))
  return launchPythonWorker(name, startupError, { executable: python, args: frozen ? [] : undefined, env, data })
}

export function createNoteService(events) {
  let agent, data, worker, automation, ensureMarkdown
  const isolated = process.env.YY_NOTE_DATA && !process.env.YY_SHARED_SKILLS_DATA &&
    !process.env.YY_SKILLS_DATA && !process.env.YY_WRITE_DATA
  const library = isolated ? undefined : skillPaths().library
  function launch(name, startupError) {
    data ??= notePath()
    worker = startNote(name, startupError, data)
    return worker
  }
  return createPythonService('note', null, launch, {
    matches: route => /^\/api\/note\/agent(?:\/|$)/.test(route) || readNotes.test(route),
    allowDelete: route => readNotes.test(route),
    onDemand: route => readNotes.test(route) || route === '/api/note/agent/paper-status',
    limit: route => route === '/api/note/agent/send' ? 6 * 1024 * 1024 : readNotes.test(route) ? 256 * 1024 : 128 * 1024,
    busy: () => !!(agent?.busy() || automation?.busy()),
    async started(current) {
      const getPort = async () => (await current.ready).port
      const stopWatching = watchPaperNotes(events, data)
      let session
      try {
        const { createNoteAutomations } = await import('./automations.mjs')
        const { createMarkdownInstaller } = await import('./markdown-binding.mjs')
        ensureMarkdown = createMarkdownInstaller(data)
        session = await createNoteAutomations({ events, data, getPort, ensureMarkdown })
      } catch (error) {
        diagnose('note', 'automation.start.error', { error }, 'error')
        // A damaged automation journal must not make the editor unavailable.
        return stopWatching
      }
      automation = session
      return () => {
        stopWatching()
        if (automation === session) automation = undefined
        void session.close()
      }
    },
    async handle(req, res, next) {
      const paper = readNotes.exec(req.url.split('?')[0])
      if (paper) return paperNotes(req, res, worker, paper[1])
      const { createNoteAgent } = await import('./agent.mjs')
      agent ??= createNoteAgent({ data, python, library, getPort: async () => (await worker.ready).port,
        getAutomation: () => automation, ensureMarkdown: (...args) => ensureMarkdown?.(...args) })
      return agent(req, res, next)
    },
    shutdown: () => Promise.all([agent?.shutdown(), automation?.close()]),
  })
}
