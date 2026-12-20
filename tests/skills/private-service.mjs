import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createSkillsService } from '../../backend/src/skills-proxy.mjs'
import { createWorkspaceMiddleware } from '../../backend/src/workspace.mjs'

export const python = resolve(import.meta.dirname, '../../.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')

export async function isolatedHost(t) {
  const temp = resolve(tmpdir())
  const root = await mkdtemp(join(temp, 'yy-skills-service-'))
  const settings = {
    YY_SKILLS_PORT: '0', YY_SKILLS_DATA: join(root, 'Skills'), YY_SHARED_SKILLS_DATA: join(root, 'Library'),
    YY_SKILLS_CATALOG_REPO: '',
    YY_WRITE_DATA: join(root, 'Write'), YY_NOTE_DATA: join(root, 'Note'),
  }
  const previous = Object.entries(settings).map(([key]) => [key, process.env[key]])
  Object.assign(process.env, settings)
  // This isolated host has no Orca, Read, Write or Note service. Do not call the
  // Agent, synchronization or GitHub routes, even if Orca happens to be running.
  const app = createWorkspaceMiddleware({ services: [createSkillsService()] })
  const host = createServer((req, res) => app(req, res, () => res.writeHead(404).end()))
  t.after(async () => {
    await app.shutdown()
    host.closeAllConnections()
    await new Promise(resolve => host.close(resolve))
    for (const [key, old] of previous) {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    }
    assert.equal(dirname(root), temp)
    assert.match(basename(root), /^yy-skills-service-[a-zA-Z0-9]+$/)
    await rm(root, { recursive: true })
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const origin = 'http://127.0.0.1:' + host.address().port
  return { origin, settings }
}
