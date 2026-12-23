import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { pdfStandardFonts } from '../../vite.config.mjs'

// Use the production UI without a server. Intercept the entire browser
// context, including popups, so tests can't reach a user's running instance.
export async function writeBrowser(t, viewport) {
  const { output } = await build({
    root: fileURLToPath(new URL('../../frontend/', import.meta.url)),
    configFile: false, publicDir: false, logLevel: 'error', build: { write: false, minify: false },
  })
  const files = new Map(output.map(file => ['/' + file.fileName, file]))
  const mime = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css',
    png: 'image/png', svg: 'image/svg+xml' }
  const origin = 'http://127.0.0.1:5173'
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport, serviceWorkers: 'block' })
  page.setDefaultTimeout(8000)
  const unexpected = []
  page.on('pageerror', error => unexpected.push(error.message))
  page.on('popup', () => unexpected.push('外部窗口'))
  function mockApi(handle) {
    return page.context().route('**/*', async route => {
      const req = route.request(), url = new URL(req.url()), path = url.pathname
      if (url.origin === origin && path.startsWith('/api/')) {
        const json = body => route.fulfill({ json: body })
        return handle({ req, route, path, json })
      }
      if (url.origin === origin && req.method() === 'GET') {
        const item = files.get(path)
        if (item) return route.fulfill({ contentType: mime[path.split('.').at(-1)] || 'application/octet-stream',
          body: item.type === 'chunk' ? item.code : Buffer.from(item.source) })
        if (path.startsWith('/pdfjs/standard_fonts/')) {
          const source = pdfStandardFonts.get(path.slice('/pdfjs/standard_fonts/'.length))
          if (source) return route.fulfill({ body: await readFile(source) })
        }
      }
      unexpected.push(req.method() + ' ' + path)
      return route.abort()
    })
  }
  return { page, origin, mockApi, unexpected }
}
