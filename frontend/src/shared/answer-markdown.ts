import { Marked } from 'marked'
import DOMPurify from 'dompurify'
import katex from 'katex'
import 'katex/dist/katex.min.css'

// Extract math inside Markdown tokens, never inside fenced or inline code.
// Raw HTML, links and remote images are not active content in an answer.
export function answerContent(text: string, localLink?: (target: string, label: string) => Node | undefined,
    documentImage?: (target:string, alt:string) => Node | undefined) {
  if (text.length > (documentImage ? 786432 : 64000)) return document.createTextNode(text)
  const equations: { source: string; display: boolean }[] = []
  const targets: string[] = []
  const images: {href:string; text:string}[] = []
  const parser = new Marked({
    gfm: true,
    renderer: {
      html: () => '',
      image: ({ href, text }) => documentImage
        ? '<span data-picture="' + (images.push({href,text}) - 1) + '"></span>' : '',
      link({ tokens, href }) {
        const label = this.parser.parseInline(tokens)
        if (!localLink) return label
        return '<span data-local="' + (targets.push(href) - 1) + '">' + label + '</span>'
      },
    },
    extensions: [{
      name: 'equation', level: 'inline',
      start: src => src.search(/\$|\\[([]/),
      tokenizer(src) {
        const match = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\((.+?)\\\)|\$(?!\s)((?:\\.|[^$\\\n])+?)\$)/.exec(src)
        if (match) return { type: 'equation', raw: match[0], source: match.slice(1).find(Boolean), display: !!(match[1] || match[2]) }
      },
      renderer(token) {
        const i = equations.push({ source: token.source, display: token.display }) - 1
        return '<span data-math="' + i + '"></span>'
      },
    }],
  })
  const fragment = DOMPurify.sanitize(parser.parse(text, { async: false }), {
    RETURN_DOM_FRAGMENT: true, ALLOW_DATA_ATTR: false, ALLOWED_ATTR: ['data-math', 'data-local', 'data-picture', 'start'],
    ALLOWED_TAGS: ['span', 'p', 'em', 'strong', 'del', 'ul', 'ol', 'li', 'table', 'thead', 'tbody',
      'tr', 'td', 'th', 'blockquote', 'pre', 'code', 'hr', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
  })
  if (!fragment) return document.createTextNode(text)
  if (documentImage) for (const span of fragment.querySelectorAll<HTMLElement>('span[data-picture]')) {
    const image = images[Number(span.dataset.picture)]
    if (image) span.replaceWith(documentImage(image.href, image.text) ?? document.createTextNode(image.text))
  }
  // The renderer never inserts hrefs. A caller may map a known output to an
  // existing control, keeping arbitrary URLs and file paths inert.
  if (localLink) for (const span of fragment.querySelectorAll<HTMLElement>('span[data-local]')) {
    if (span.querySelector('img,button')) continue
    const node = localLink(targets[Number(span.dataset.local)], span.textContent || '')
    if (node) span.replaceWith(node)
  }
  for (const el of fragment.querySelectorAll<HTMLElement>('span[data-math]')) {
    const eq = equations[Number(el.dataset.math)]
    if (!eq) continue
    if (eq.source.length > 3000 || Number(el.dataset.math) >= 128) {
      el.textContent = eq.source
      continue
    }
    try {
      katex.render(eq.source, el, { displayMode: eq.display, throwOnError: false,
        trust: false, maxExpand: 500, maxSize: 12, strict: 'ignore' })
    } catch { el.textContent = eq.source }
  }
  return fragment
}
