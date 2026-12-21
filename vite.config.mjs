import { fileURLToPath } from 'node:url'
import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineConfig } from 'vite'
import { createWorkspaceMiddleware } from './backend/src/workspace.mjs'
import { installFontNotices } from './scripts/font-audit.mjs'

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
      cpSync(join(pdfRoot, '../lucide/LICENSE'), join(dir, 'lucide-LICENSE.txt'))
      for (const name of ['marked', 'dompurify', 'katex']) {
        cpSync(join(pdfRoot, '..', name, 'LICENSE'), join(dir, name + '-LICENSE.txt'))
      }
      cpSync(join(pdfRoot, '../dompurify/LICENSE-MPL'), join(dir, 'dompurify-LICENSE-MPL.txt'))
      const editorPackages = [
        'codemirror', 'crelt', 'style-mod', 'w3c-keyname', '@marijn/find-cluster-break',
        '@lezer/common', '@lezer/highlight', '@lezer/lr', '@codemirror/autocomplete', '@codemirror/commands',
        '@codemirror/language', '@codemirror/legacy-modes', '@codemirror/lint', '@codemirror/search',
        '@codemirror/state', '@codemirror/streamparser', '@codemirror/view',
      ]
      writeFileSync(join(dir, 'codemirror-LICENSES.txt'), editorPackages.map(name =>
        name + '\n' + readFileSync(join(pdfRoot, '..', name, 'LICENSE'), 'utf8')).join('\n'))
      installFontNotices(dir)
    },
  }
}
function registerWorkspace(server) {
  const workspace = createWorkspaceMiddleware()
  server.middlewares.use(workspace)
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
