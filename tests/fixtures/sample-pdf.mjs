// Shared deterministic PDF. Pages 1–10 and 12 have two text columns and
// a vector figure. Page 11 is a graphic only. The outline jumps to page 4.
export function samplePDF(title = 'Sample') {
  const pages = Array.from({ length: 12 }, (_, i) => 4 + i * 2)
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 28 0 R >>',
    `<< /Type /Pages /Count 12 /Kids [${pages.map(id => id + ' 0 R').join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /Name /F1 /BaseFont /Helvetica >>',
  ]
  for (const [index, id] of pages.entries()) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${id + 1} 0 R ` +
      '/Resources << /Font << /F1 3 0 R >> >> >>',
    )
    const body = index === 10 ? '0.2 0.2 0.8 rg 120 320 150 150 re f' :
      `BT /F1 18 Tf 52 682 Td (A small paper, page ${index + 1}.) Tj ` +
      '0 -42 Td (Research on sparse) Tj 0 -26 Td (attention models.) Tj ' +
      '280 26 Td (A second column) Tj 0 -26 Td (with examples.) Tj ET ' +
      '0.3 0.45 0.85 rg 52 300 236 180 re f'
    objects.push(`<< /Length ${body.length} >>\nstream\n${body}\nendstream`)
  }
  objects.push(
    '<< /Type /Outlines /First 29 0 R /Last 29 0 R /Count 1 >>',
    '<< /Title (Appendix) /Parent 28 0 R /Dest [10 0 R /Fit] >>',
    `<< /Title <feff${Buffer.from(title, 'utf16le').swap16().toString('hex')}> /Author (YY Read) >>`,
  )
  let output = '%PDF-1.4\n'
  const offsets = []
  for (const [index, object] of objects.entries()) {
    offsets.push(output.length)
    output += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xref = output.length
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  output += offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')
  output += `trailer\n<< /Root 1 0 R /Info 30 0 R /Size ${objects.length + 1} >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(output)
}
