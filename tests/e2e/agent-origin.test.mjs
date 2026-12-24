import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build, createServer, preview } from 'vite'

test('开发和预览服务隔离旧 Agent 地址，构建排除遗留网页', { timeout: 60000 }, async (t) => {
  const temp = await realpath(tmpdir())
  const fixture = await mkdtempDisposable(path.join(temp, 'yy-agent-origin-'))
  assert.equal(path.dirname(await realpath(fixture.path)), temp)
  t.after(() => fixture.remove())

  const config = {
    configFile: fileURLToPath(new URL('../../vite.config.mjs', import.meta.url)),
    root: fixture.path,
    resolve: { alias: { 'pdfjs-dist': fileURLToPath(new URL('../../node_modules/pdfjs-dist', import.meta.url)) } },
    // The isolated root resolves PDF.js through an absolute alias. Keep the
    // worker as a URL import instead of prebundling the alias as JavaScript.
    optimizeDeps: { exclude: ['pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'] },
    build: { outDir: path.join(fixture.path, 'dist') },
    logLevel: 'error',
  }
  const local = { host: '127.0.0.1', port: 0, strictPort: false }
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())

  async function staleBundle(directory) {
    const bundle = path.join(directory, 'agent-web')
    await mkdir(bundle, { recursive: true })
    await writeFile(path.join(bundle, 'web-index.html'), '<title>Legacy Agent</title>')
  }
  // Keep the production license audit enabled. A bare HTML fixture would
  // omit both required PDF.js chunks, failing before any origin is exercised.
  await writeFile(path.join(config.root, 'index.html'), `<meta charset="utf-8"><title>YY 工作台</title>
    <script type="module">
      import worker from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
      window.loadPDF = () => import('pdfjs-dist/legacy/build/pdf.mjs')
      window.workerURL = worker
    </script>`)
  await staleBundle(path.join(config.root, 'public'))
  await build(config)
  assert.equal(existsSync(path.join(config.build.outDir, 'agent-web')), false)
  // Also cover previewing an existing dist directory left behind by an older YY.
  await staleBundle(config.build.outDir)

  for (const mode of ['dev', 'preview']) {
    const server = mode === 'dev'
      ? await createServer({ ...config, server: local })
      : await preview({ ...config, preview: local })
    try {
      if (mode === 'dev') await server.listen()
      const port = server.httpServer.address().port
      const page = await browser.newPage()
      try {
        for (const route of ['/', '/web-index.html', '/@vite/client', '/src/shell/main.ts', '/api/orca/status']) {
          const response = await page.goto(`http://yy-agent.localhost:${port}${route}`)
          assert.ok([403, 404].includes(response.status()), mode + ' ' + route)
        }
        await page.goto(`http://127.0.0.1:${port}/`)
        assert.equal(await page.title(), 'YY 工作台')
        const worker = await page.evaluate(async () => {
          if (typeof window.workerURL !== 'string' || !window.workerURL) return null
          const response = await fetch(window.workerURL)
          return { status: response.status, type: response.headers.get('content-type') }
        })
        assert.equal(worker?.status, 200, mode + ' PDF worker')
        assert.match(worker.type, /javascript/i)
        for (const route of ['/web-index.html', '/agent-web/web-index.html', '/public/agent-web/web-index.html']) {
          assert.equal(await page.evaluate(async path => (await fetch(path)).status, route), 404, mode + ' ' + route)
        }
      } finally {
        await page.close()
      }
    } finally {
      await server.close()
    }
  }
})
