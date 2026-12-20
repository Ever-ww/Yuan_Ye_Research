import type { PageRect } from './annotation-store'

type Line = {
  y: number
  height: number
  runs: { left: number; right: number }[]
}

// PDF.js may emit a whole paragraph, a few words or a single glyph in a span.
// Look for a repeated gap between substantial runs in the same band of text.
// A title/abstract that crosses that gap is still treated as a full-width line.
function measure(layer: HTMLElement, page: DOMRect) {
  const runs = []
  for (const span of layer.querySelectorAll('span')) {
    if (span.childElementCount || !span.textContent?.trim()) continue
    const box = span.getBoundingClientRect()
    if (!box.width || !box.height || box.height > page.height * .08) continue
    runs.push({
      y: (box.top + box.height / 2 - page.top) / page.height,
      height: box.height / page.height,
      left: (box.left - page.left) / page.width,
      right: (box.right - page.left) / page.width,
    })
  }

  const lines: Line[] = []
  for (const run of runs.sort((a, b) => a.y - b.y)) {
    const line = lines.at(-1)
    if (!line || run.y - line.y > .75 * Math.max(line.height, run.height)) {
      lines.push({ y: run.y, height: run.height, runs: [run] })
    } else line.runs.push(run)
  }
  // Count uninterrupted strips of whitespace near the centre of the page.
  // Widths are relative to the paper, independent of zoom and display density.
  const votes = new Map<number, Line[]>()
  for (const line of lines) {
    const sorted = line.runs.sort((a, b) => a.left - b.left)
    const start = sorted[0].left
    const end = sorted.reduce((max, r) => Math.max(max, r.right), start)
    let previous = start
    for (const { left, right } of sorted) {
      if (left - previous >= .016 && previous - start >= .08 && end - left >= .08) {
        for (let i = Math.max(36, Math.ceil((previous + .003) * 100)); i <= 64 && i / 100 <= left - .003; i++) {
          if (!votes.has(i)) votes.set(i, [])
          votes.get(i)!.push(line)
        }
      }
      previous = Math.max(previous, right)
    }
  }
  const [best] = [...votes].sort(([a, x], [b, y]) => y.length - x.length || Math.abs(a - 50) - Math.abs(b - 50))
  if (!best || best[1].length < 2) return null
  const divider = best[0] / 100
  // Extend a column through continuous text even opposite a figure or an
  // empty part of the other column. Stop at full-width text and large gaps.
  const body = new Set(best[1])
  for (const order of [lines, [...lines].reverse()]) {
    let previous: Line | undefined
    for (const line of order) {
      if (line.runs.some(run => run.left < divider && run.right > divider)) {
        previous = undefined
        continue
      }
      if (body.has(line) || (previous && Math.abs(line.y - previous.y) <= 2 * previous.height)) {
        body.add(line)
        previous = line
      }
    }
  }
  return { divider, sideLines: Array.from(body, ({ y, height }) => ({ y, height })) }
}

// PDF.js attaches a complete layer. Cache only the normalized line positions
// on the stable page container, so pins keep their side during zoom/recycling.
const pages = new WeakMap<HTMLElement, ReturnType<typeof measure>>()

export function isLeftColumn(sheet: HTMLElement, page: DOMRect, rect: PageRect) {
  if (!pages.has(sheet)) {
    const layer = sheet.querySelector<HTMLElement>('.textLayer')
    if (!layer) return false
    pages.set(sheet, measure(layer, page))
  }
  const columns = pages.get(sheet)
  // Anchor on the start of the line. Older saved selection boxes can extend
  // past the gutter when the browser used a wider fallback font.
  if (!columns || rect.x >= columns.divider) return false
  const y = rect.y + rect.h / 2
  return columns.sideLines.some(line => Math.abs(line.y - y) < .8 * line.height)
}
