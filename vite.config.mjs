import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineConfig } from 'vite'
import { createWorkspaceMiddleware } from './backend/src/workspace.mjs'
import { installFontNotices } from './scripts/font-audit.mjs'
import { installFrontendLicenses, verifyDistFrontendLicenses } from './scripts/frontend-licenses.mjs'

const control = createRequire(import.meta.url)('./backend/src/yy/workspace-control.cjs')
const local = { host: '127.0.0.1', port: 5173, strictPort: true }
// Serve only the runtime's auxiliary resources. The matching worker is a Vite URL import.
const pdfRoot = fileURLToPath(new URL('./node_modules/pdfjs-dist/', import.meta.url))
const auxiliary = ['cmaps', 'iccs', 'wasm']
// PDF.js requests fixed filenames. Pick the same sources for dev, tests and
// release, never copying the older Liberation fonts from the npm package.
const standard = join(pdfRoot, 'standard_fonts')
const liberation = fileURLToPath(new URL('./resources/fonts/liberation-sans/', import.meta.url))
export const pdfStandardFonts = new Map()
for (const name of readdirSync(standard)) {
  if (name === 'LICENSE_FOXIT' || /^Foxit\w+\.pfb$/.test(name)) {
    pdfStandardFonts.set(name, join(standard, name))
  }
}
for (const style of ['Regular', 'Bold', 'Italic', 'BoldItalic']) {
  const name = 'LiberationSans-' + style + '.ttf'
  pdfStandardFonts.set(name, join(liberation, name))
}
pdfStandardFonts.set('LICENSE_LIBERATION', join(liberation, 'LICENSE_LIBERATION'))

function pdfResources() {
  return {
    name: 'yy-read-pdf-resources',
    configureServer(server) {
      const resources = new Map()
      for (const [name, source] of pdfStandardFonts) resources.set('/pdfjs/standard_fonts/' + name, source)
      for (const dir of auxiliary) {
        for (const file of readdirSync(join(pdfRoot, dir))) {
          resources.set('/pdfjs/' + dir + '/' + file, join(pdfRoot, dir, file))
        }
      }
      server.middlewares.use((req, res, next) => {
        const file = resources.get(req.url.split('?')[0])
        if (!file) return next()
        res.setHeader('Content-Type', file.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream')
        res.end(readFileSync(file))
      })
    },
    writeBundle({ dir }) {
      const fonts = join(dir, 'pdfjs', 'standard_fonts')
      mkdirSync(fonts, { recursive: true })
      for (const [name, source] of pdfStandardFonts) copyFileSync(source, join(fonts, name))
      for (const entry of [...auxiliary, 'LICENSE']) {
        cpSync(join(pdfRoot, entry), join(dir, 'pdfjs', entry), { recursive: true })
      }
      installFrontendLicenses(dir)
      installFontNotices(dir)
      verifyDistFrontendLicenses(dir)
    },
  }
}
function registerWorkspace(server) {
  const workspace = createWorkspaceMiddleware({exit:() => {
    if (typeof server.close === 'function') void server.close()
    else server.httpServer?.close()
  }})
  server.middlewares.use(workspace)
  if (server.httpServer) control.exposeWorkspace(server.httpServer, workspace, async () => {
    await server.close()
    await workspace.shutdown()
    return 0
  })
  server.httpServer?.once('close', () => {
    workspace.shutdown().catch(error => server.config.logger.error(error.message))
  })
}

export default defineConfig({
  root: fileURLToPath(new URL('./frontend/', import.meta.url)),
  // YY imports its own assets. Never copy generated Orca files left by older installations.
  publicDir: false,
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    assetsInlineLimit(file) {
      if (/\.(?:woff2?|ttf)$/i.test(file)) return false
    },
  },
  server: local,
  preview: local,
  plugins: [pdfResources(), {
    name: 'yy-workspace',
    configureServer: registerWorkspace,
    configurePreviewServer: registerWorkspace,
  }],
})
