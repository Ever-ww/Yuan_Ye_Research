// Native lifecycle control. HTTP exposes only the instance ID, never a command
// or credential. Each listener has a new private pipe and per-user access key.
const { randomBytes } = require('node:crypto')
const { mkdirSync, readFileSync, unlinkSync, writeFileSync } = require('node:fs')
const { createServer, createConnection } = require('node:net')
const { homedir, tmpdir } = require('node:os')
const { join } = require('node:path')

const directory = () => join(process.env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'YY-Research', 'run')
const keyFile = id => join(directory(), id + '.key')
const pipe = id => process.platform === 'win32' ? '\\\\.\\pipe\\yy-research-' + id : join(tmpdir(), 'yy-' + id + '.sock')

// One short request and one short reply per connection. Ignore partial and
// malformed requests. Don't start a shutdown on a socket error or disconnect.
function read(socket, timeout, done) {
  let data = ''
  socket.setTimeout(timeout, () => socket.destroy())
  socket.on('error', () => socket.destroy())
  socket.on('data', chunk => {
    data += chunk.toString('utf8')
    if (data.length > 96) return socket.destroy()
    if (!data.endsWith('\n')) return
    socket.setTimeout(0)
    socket.removeAllListeners('data')
    if (!socket.destroyed) done(data.slice(0, -1))
  })
}

function exposeWorkspace(http, workspace, stop, afterStop = () => {}) {
  const id = randomBytes(16).toString('hex')
  const secret = randomBytes(32).toString('hex')
  const file = keyFile(id)
  let stopping = false
  const control = createServer(socket => {
    read(socket, 2500, async message => {
      if (stopping) return socket.end('ERROR\n')
      if (message === secret + ' PING') return socket.end('OK\n')
      if (message === secret + ' CHECK') {
        let status = 'ERROR'
        try { status = await workspace.closeStatus() } catch {}
        return socket.end(status + '\n')
      }
      if (message !== secret + ' STOP') return socket.end('ERROR\n')
      stopping = true
      let code = 1
      try { code = await stop() } catch {}
      socket.end(code === 0 ? 'STOPPED\n' : 'ERROR\n', () => afterStop(code))
    })
  })
  const identify = (req, res) => {
    if (req.url === '/api/yy/health') res.setHeader('X-YY-Instance', id)
  }
  function cleanup() {
    http.off('request', identify)
    if (control.listening) control.close()
    try { unlinkSync(file) } catch {}
  }
  function open() {
    const address = http.address()
    if (!address || address.address !== '127.0.0.1') return
    try {
      mkdirSync(directory(), { recursive: true, mode: 0o700 })
      writeFileSync(file, address.port + ':' + secret, { flag: 'wx', mode: 0o600 })
    } catch {
      // Own-process shutdown still works if the profile cannot be written.
      return
    }
    http.once('close', cleanup)
    control.on('error', cleanup)
    control.listen(pipe(id), () => {
      if (http.listening) http.prependListener('request', identify)
      else cleanup()
    })
    control.unref()
  }
  if (http.listening) open()
  else http.once('listening', open)
}

function workspaceControl(port, id) {
  if (!/^[a-f0-9]{32}$/.test(id ?? '')) throw Error('EADDRINUSE')
  let record
  try { record = readFileSync(keyFile(id), 'utf8') } catch { throw Error('EADDRINUSE') }
  const [bound, secret] = record.split(':')
  if (bound !== String(port) || !/^[a-f0-9]{64}$/.test(secret)) throw Error('EADDRINUSE')
  function send(command) {
    return new Promise(resolve => {
      const socket = createConnection(pipe(id), () => socket.write(secret + ' ' + command + '\n'))
      socket.once('close', () => resolve('ERROR'))
      // Sequential plugin cleanup can precede a 50-second Orca release.
      read(socket, command === 'STOP' ? 120000 : 2500, resolve)
    })
  }
  return {
    verify: async () => await send('PING') === 'OK',
    closeStatus: () => send('CHECK'),
    stop: async () => await send('STOP') === 'STOPPED' ? 0 : 1,
  }
}

module.exports = { exposeWorkspace, workspaceControl }
