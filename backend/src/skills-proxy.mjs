import { createPythonService } from './python-proxy.mjs'

export function createSkillsService() {
  let agent
  return createPythonService('skills', path => path === '/api/skills/library/upload' ? 25 * 1024 ** 2 : 128 * 1024,
    undefined, {
      matches: route => /^\/api\/skills\/agent(?:\/|$)/.test(route),
      limit: route => route === '/api/skills/agent/send' ? 6 * 1024 ** 2 :
        route === '/api/skills/agent/review' ? 256 * 1024 : 128 * 1024,
      busy: () => !!agent?.busy(),
      async handle(req, res, next) {
        const { createSkillsAgent } = await import('./orca/skills-agent.mjs')
        agent ??= createSkillsAgent()
        return agent(req, res, next)
      },
      shutdown: () => agent?.shutdown(),
    })
}
