const { fork } = require('node:child_process')
const { join } = require('node:path')

function workspaceOrigin(port = process.env.YY_PORT || '5173') {
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw Error('YY_PORT 无效。')
  return 'http://127.0.0.1:' + port
}

// The short-lived probe exits after verifying an existing host. Pin its
// private channel here so a later process on the same port cannot be stopped.
function startWorkspace(root, executable) {
  const port = process.env.YY_PORT || '5173'
  let shared
  const child = fork(join(root, 'scripts/launch-yy.mjs'), [], {
    cwd: root, execPath: executable, execArgv: [], windowsHide: true,
    env: { ...process.env, YY_NO_OPEN: '1', YY_DESKTOP_CHILD: '1' },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const result = Promise.withResolvers()
  const closed = new Promise(resolve => {
    child.once('close', code => {
      result.reject(Error('START_FAILED'))
      resolve(code)
    })
  })
  child.on('error', () => result.reject(Error('START_FAILED')))
  child.once('message', status => {
    if (status?.type !== 'ready' || typeof status.owned !== 'boolean') {
      return result.reject(Error(status?.code || 'START_FAILED'))
    }
    try {
      if (!status.owned && !stopping) {
        const control = require(join(root, 'backend/src/yy/workspace-control.cjs'))
        shared = control.workspaceControl(port, status.instance)
      }
      result.resolve(status.owned)
    } catch (error) { result.reject(error) }
  })
  const timer = setTimeout(() => result.reject(Error('TIMEOUT')), 25000)
  let stopping
  let nextCheck = 0
  return {
    ready: result.promise.finally(() => clearTimeout(timer)),
    closed,
    closeStatus() {
      if (stopping) return Promise.resolve('ERROR')
      if (shared) return shared.closeStatus()
      if (!child.connected) return Promise.resolve('ERROR')
      const id = ++nextCheck
      return new Promise(resolve => {
        function finish(status = 'ERROR') {
          clearTimeout(timeout)
          child.off('message', receive)
          child.off('disconnect', finish)
          resolve(status)
        }
        function receive(message) {
          if (message?.type === 'close-status' && message.id === id) finish(message.status)
        }
        const timeout = setTimeout(finish, 2500)
        child.on('message', receive)
        child.once('disconnect', finish)
        child.send({ type: 'check-close', id }, error => { if (error) finish() })
      })
    },
    stop() {
      if (stopping) return stopping
      if (shared) return stopping = shared.stop()
      stopping = closed
      if (child.connected) {
        child.send({ type: 'shutdown' }, error => {
          if (error && child.connected) child.disconnect()
        })
      }
      return closed
    },
  }
}

module.exports = { startWorkspace, workspaceOrigin }
