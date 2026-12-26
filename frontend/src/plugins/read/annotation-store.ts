import { readStream, request, responseFor } from './api'
import { refreshXiaoshi } from './xiaoshi'

export type PageRect = { page: number; x: number; y: number; w: number; h: number }
export type Anchor = { id: string; text: string; rects: PageRect[] }
export type Answer = { id: string; question: string; answer: string; created: string }
export const highlightColors = {
  yellow: '黄色', green: '绿色', blue: '蓝色', pink: '粉色', purple: '紫色', orange: '橙色',
}
export type HighlightColor = keyof typeof highlightColors
export type Group = Anchor & { highlighted: boolean; color: HighlightColor; answers: Answer[] }

export function anchorOf({ id, text, rects }: Anchor): Anchor {
  return { id, text, rects }
}

export function annotations(paperId: string, signal: AbortSignal) {
  const path = '/items/' + paperId + '/annotations'
  return {
    load: () => request<Group[]>(path, signal),
    highlight: (anchor: Anchor, highlighted: boolean, color?: HighlightColor) =>
      request<Group | null>(path + '/highlight', signal, { anchor: anchorOf(anchor), highlighted, color }),
    remove: (id: string, answerId?: string) =>
      request<Group | null>(path + '/delete', signal, { id, answerId }),
    async resetChat(revision: string) {
      const result = await request<{ reset: boolean }>(path + '/reset-chat', signal, { revision, confirm: true })
      if (result.reset !== true) throw new Error('未能确认小释会话是否已重置。')
    },
    async ask(anchor: Anchor, question: string, revision: string, cancel: AbortSignal,
      delta: (s: string) => void, recover = false) {
      const response = await responseFor(path + '/ask', cancel, {
        anchor: anchorOf(anchor), question, revision, ...(recover && { recover: true }),
      })
      return readStream(response, cancel, delta, '问答连接中断，请检查 Orca 中的小释对话。', frame => {
        const result = frame?.group as Group | undefined
        if (result?.id === anchor.id && result.answers?.length) return result
      }, () => { void refreshXiaoshi().catch(() => {}) })
    },
  }
}

export function selectionRects(layer: HTMLElement, range: Range, page: number): PageRect[] {
  const box = layer.getBoundingClientRect()
  if (!box.width || !box.height) return []
  const rects: PageRect[] = []
  for (const r of range.getClientRects()) {
    if (!r.width || !r.height || r.height > box.height / 3) continue
    const x = Math.max(0, (r.left - box.left) / box.width)
    const y = Math.max(0, (r.top - box.top) / box.height)
    const w = Math.min(1, (r.right - box.left) / box.width) - x
    const h = Math.min(1, (r.bottom - box.top) / box.height) - y
    if (w <= 0 || h <= 0) continue
    const prev = rects.at(-1)
    // A DOM Range can report both a span and its text, or one box per glyph.
    if (prev && Math.abs(y - prev.y) < .0005 && Math.abs(h - prev.h) < .001 &&
        x >= prev.x - .0001 && x <= prev.x + prev.w + .002) {
      prev.w = Math.max(prev.w, x + w - prev.x)
    } else rects.push({ page, x, y, w, h })
  }
  return rects
}

// Text offsets survive PDF.js recycling and zoom; the same words can occur more than once.
export async function selectionId(page: number, offset: number, text: string) {
  const key = new TextEncoder().encode(JSON.stringify([page, offset, text]))
  const digest = await crypto.subtle.digest('SHA-256', key)
  return Array.from(new Uint8Array(digest, 0, 16), n => n.toString(16).padStart(2, '0')).join('')
}

export function drawRects(element: HTMLElement, rects: PageRect[], className: string) {
  const marks = document.createElement('div')
  marks.className = className
  for (const { x, y, w, h } of rects) {
    const mark = document.createElement('i')
    Object.assign(mark.style, { left: x * 100 + '%', top: y * 100 + '%', width: w * 100 + '%', height: h * 100 + '%' })
    marks.append(mark)
  }
  element.append(marks)
  return marks.firstElementChild
}
