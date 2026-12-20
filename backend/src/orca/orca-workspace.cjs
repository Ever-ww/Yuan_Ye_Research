'use strict'

// Orca's bots.session.start always resolves to the Bot's home. Native project
// chats instead bind a structured agent to an existing local folder worktree.
// Only the server supplies the project root. No submitted prompt, file path
// or skill is ever interpreted as a workspace selector or a permission option.
const { isAbsolute, parse, resolve } = require('node:path')
const { lstat, realpath } = require('node:fs/promises')

const same = (left, right) => typeof left === 'string' && isAbsolute(left) &&
  (process.platform === 'win32'
    ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
    : resolve(left) === resolve(right))

const label = value => typeof value === 'string'
  ? value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 100) : ''

function check(ok) {
  if (!ok) throw Error('workspace')
}

async function localFolder(call, cwd, create, projectName, signal) {
  check(typeof cwd === 'string' && isAbsolute(cwd) && resolve(cwd) !== parse(cwd).root &&
    !/^[\\/]{2}/.test(cwd) && !/[\x00-\x1f]/.test(cwd))
  const stat = await lstat(cwd).catch(() => null)
  check(stat?.isDirectory() && !stat.isSymbolicLink() && same(await realpath(cwd).catch(() => null), cwd))
  signal?.throwIfAborted()
  const { repos } = await call('repo.list')
  const hits = repos.filter(repo => same(repo.path, cwd))
  check(hits.length <= 1)
  let [repo] = hits
  if (!repo && create) {
    signal?.throwIfAborted()
    const name = label(projectName)
    const added = await call('repo.add', { path: cwd, kind: 'folder',
      ...(name && { displayName: 'YY · ' + name }) })
    repo = added.repo
  }
  check(repo?.kind === 'folder' && typeof repo.id === 'string' && repo.id && same(repo.path, cwd) &&
    !repo.hiddenAt && !repo.sshConnectionId && (!repo.executionHostId || repo.executionHostId === 'local'))
  const id = repo.id + '::' + repo.path
  const { worktree, botOwned } = await call('worktree.show', { worktree: 'id:' + id })
  check(!botOwned && worktree?.hostId === 'local' && worktree.id === id && same(worktree.path, cwd))
  return id
}

async function confirmProjectChat(call, cwd, sessionId, signal) {
  const id = await localFolder(call, cwd, false, null, signal)
  const view = await call('session.tabs.list', { worktree: 'id:' + id })
  check(view.worktree === id && view.tabs?.some(tab =>
    tab.type === 'agent-session' && tab.sessionId === sessionId))
}

async function launchProjectChat({ call, launchProject }, input, signal) {
  const { capabilities } = await call('status.get')
  if (!['agent.launch.v2', 'agent.launch.surface.v1', 'agent.launch.local-presentation.v1']
    .every(key => capabilities?.includes(key))) throw Error('workspace')
  const worktree = await localFolder(call, input.cwd, true, input.projectName, signal)
  const { agent, model, effort } = input.selection
  const options = { ...(model && { model }), ...(effort && { effort }) }
  signal?.throwIfAborted()
  // Never set permissions, request a shell or submit a prompt on launch.
  // The launch receipt proves placement before any user text is sent.
  const target = { kind: 'existing', worktree: 'id:' + worktree }
  const launch = {
    agent, surface: 'chat',
    ...(Object.keys(options).length && { sessionOptions: options }),
  }
  const { outcome, worktreeId } = await launchProject(target, launch, capabilities)
  check(worktreeId === worktree && outcome?.kind === 'structured')
  return outcome.sessionId
}

async function nameProjectChat(call, sessionId, title) {
  const name = label(title) || '小编'
  await call('agentSession.rename', { sessionId, name, expectedNameSource: null })
}

module.exports = { confirmProjectChat, launchProjectChat, nameProjectChat }
