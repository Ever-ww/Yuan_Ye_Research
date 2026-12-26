import assert from 'node:assert/strict'
import { existsSync, mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createServer, preview } from 'vite'
import { startWorkspace } from '../../desktop/workspace.cjs'

for (const mode of ['dev', 'preview']) {
  test('桌面端可退出 Vite ' + mode + ' 工作台，退出后清除本次控制凭据', {timeout: 25000}, async t => {
    const home = mkdtempDisposableSync(join(tmpdir(), 'yy-vite-'))
    const previous = { ...process.env }
    let server
    t.after(async () => {
      if (server?.httpServer.listening) await server.close()
      for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]
      Object.assign(process.env, previous)
      home.remove()
    })
    process.env.LOCALAPPDATA = home.path
    process.env.YY_LOG_DIR = join(home.path, 'logs')
    process.env.YY_SKILLS_CATALOG_REPO = ''
    for (const plugin of ['READ', 'WRITE', 'NOTE', 'SKILLS']) {
      process.env['YY_' + plugin + '_DATA'] = join(home.path, plugin)
      process.env['YY_' + plugin + '_PORT'] = '0'
      process.env['YY_' + plugin + '_ORCA_DISABLED'] = '1'
    }
    const listen = { host: '127.0.0.1', port: 0, strictPort: false, hmr: false }
    // Only exercise the host lifecycle, without racing a frontend dependency scan on teardown.
    const config = { logLevel: 'error', cacheDir: join(home.path, 'vite'), server: listen, preview: listen,
      optimizeDeps: { noDiscovery: true, include: [] } }
    server = mode === 'dev' ? await createServer(config) : await preview(config)
    if (mode === 'dev') await server.listen()
    const port = String(server.httpServer.address().port)
    process.env.YY_PORT = port
    const health = await fetch('http://127.0.0.1:' + port + '/api/yy/health')
    const id = health.headers.get('x-yy-instance')
    assert.equal((await health.json()).app, 'yy-research')
    assert.ok(id)
    const key = join(home.path, 'YY-Research', 'run', id + '.key')
    assert.ok(existsSync(key))
    const desktop = startWorkspace(join(import.meta.dirname, '../..'), process.execPath)
    assert.equal(await desktop.ready, false)
    assert.equal(await desktop.closeStatus(), 'OK')
    assert.equal(await desktop.stop(), 0)
    assert.equal(server.httpServer.listening, false)
    assert.equal(existsSync(key), false)
  })
}
