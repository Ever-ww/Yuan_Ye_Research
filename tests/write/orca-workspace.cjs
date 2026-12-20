'use strict'

// Keep the fake project and real CLI pipe on the same Orca RPC shape.
function projectHandlers(sessionId, path = process.cwd()) {
  const worktree = { path, id: 'folder::' + path, hostId: 'local' }
  return {
    'repo.list': () => ({ repos: [{ id: 'folder', path, kind: 'folder' }] }),
    'worktree.show': () => ({ worktree }),
    'status.get': () => ({ capabilities: [
      'agent.launch.v2', 'agent.launch.surface.v1', 'agent.launch.local-presentation.v1',
    ] }),
    'agent.launch': () => ({ worktreeId: worktree.id, outcome: { kind: 'structured', sessionId } }),
    'agentSession.rename': ({ name }) => ({ name, applied: true }),
    'session.tabs.list': () => ({ worktree: worktree.id, tabs: [{ type: 'agent-session', sessionId }] }),
  }
}

module.exports = { projectHandlers }
