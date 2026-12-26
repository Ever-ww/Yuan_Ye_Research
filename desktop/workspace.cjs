const { fork } = require('node:child_process')
const { join } = require('node:path')

function workspaceOrigin(port = process.env.YY_PORT || '5173') {
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw Error('YY_PORT 无效。')
  return 'http://127.0.0.1:' + port
}

// Only this handle can shut down the child. A port match never grants ownership.
function startWorkspace(root, executable) {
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
    if (status?.type === 'ready' && typeof status.owned === 'boolean') result.resolve(status.owned)
    else result.reject(Error(status?.code || 'START_FAILED'))
  })
  const timer = setTimeout(() => result.reject(Error('TIMEOUT')), 25000)
  let stopping = false
  return {
    ready: result.promise.finally(() => clearTimeout(timer)),
    closed,
    stop() {
      if (!stopping && child.connected) {
        stopping = true
        child.send({ type: 'shutdown' }, error => {
          if (error && child.connected) child.disconnect()
        })
      }
      return closed
    },
  }
}

module.exports = { startWorkspace, workspaceOrigin }
