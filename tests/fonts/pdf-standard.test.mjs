import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import test from 'node:test'
import { chromium } from 'playwright-core'
import config from '../../vite.config.mjs'

const families = ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique', 'Times-Roman']
const sample = 'Research 3.14'

// Unembedded PDF standard fonts force the viewer to obtain their fallback files.
function specimen() {
  const names = families.map((_, i) => '/F' + i + ' ' + (5 + i) + ' 0 R')
  const text = families.map((_, i) => `BT /F${i} 20 Tf 10 ${170 - 40 * i} Td (${sample}) Tj ET`).join('\n')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /MediaBox [0 0 200 200] /Parent 2 0 R /Contents 4 0 R /Resources << /Font << ' +
      names.join(' ') + ' >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    ...families.map(name => `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`),
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((body, i) => {
    const offset = String(pdf.length).padStart(10, '0')
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`
    return offset + ' 00000 n \n'
  })
  const count = objects.length + 1
  return pdf + `xref\n0 ${count}\n0000000000 65535 f \n${offsets.join('')}` +
    `trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`
}

test('Read 与 Write 的 PDF.js 能加载四种 OFL 字形和 Foxit 回退字体，文字可选取且可见', async t => {
  const plugin = config.plugins.find(entry => entry.name === 'yy-read-pdf-resources')
  let serveResources
  plugin.configureServer({ middlewares: { use(fn) { serveResources = fn } } })
  const requests = new Set()
  const server = createServer((req, res) => {
    if (req.url === '/') return res.setHeader('Content-Type', 'text/html').end('<!doctype html>')
    if (req.url === '/pdf.mjs' || req.url === '/pdf.worker.min.mjs') {
      const file = new URL('../../node_modules/pdfjs-dist/legacy/build' + req.url, import.meta.url)
      return res.setHeader('Content-Type', 'text/javascript').end(readFileSync(file))
    }
    if (req.url.startsWith('/pdfjs/standard_fonts/')) requests.add(req.url.split('/').pop())
    serveResources(req, res, () => res.writeHead(404).end())
  })
  t.after(() => server.close())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const warnings = []
  page.on('console', entry => { if (/font/i.test(entry.text())) warnings.push(entry.text()) })
  await page.goto(origin)
  const result = await page.evaluate(async data => {
    const pdfjs = await import('/pdf.mjs')
    pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs'
    const task = pdfjs.getDocument({
      data: new TextEncoder().encode(data), useSystemFonts: false, disableWorkerRendering: true,
      standardFontDataUrl: location.origin + '/pdfjs/standard_fonts/',
    })
    try {
      const pdf = await task.promise
      const page = await pdf.getPage(1)
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 200
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      await page.render({ viewport: page.getViewport({ scale: 1 }), canvas, canvasContext: ctx }).promise
      const { items } = await page.getTextContent()
      const pixels = Array.from({ length: 5 }, (_, i) => {
        const row = ctx.getImageData(0, 40 * i, 200, 40).data
        return row.reduce((count, value, j) => count + Number(j % 4 === 0 && value < 128), 0)
      })
      return { text: items.map(item => item.str).filter(Boolean), pixels }
    } finally {
      await task.destroy()
    }
  }, specimen())
  assert.deepEqual(warnings, [])
  assert.deepEqual(result.text, families.map(() => sample))
  assert.ok(result.pixels.every(n => n > 100), 'Missing glyphs in ' + result.pixels)
  assert.ok(result.pixels[1] > result.pixels[0] && result.pixels[3] > result.pixels[2])
  const variants = ['Regular', 'Bold', 'Italic', 'BoldItalic'].map(name => 'LiberationSans-' + name + '.ttf')
  assert.deepEqual(requests, new Set([...variants, 'FoxitSerif.pfb']))
  for (const name of [...variants, 'LICENSE_LIBERATION']) {
    const res = await fetch(origin + '/pdfjs/standard_fonts/' + name)
    assert.equal(res.status, 200)
    assert.deepEqual(Buffer.from(await res.arrayBuffer()),
      readFileSync(new URL('../../resources/fonts/liberation-sans/' + name, import.meta.url)))
  }
})
