import { basicSetup } from 'codemirror'
import { EditorState, Prec, Compartment, StateEffect, StateField } from '@codemirror/state'
import { EditorView, keymap, Decoration, type DecorationSet } from '@codemirror/view'
import { StreamLanguage, syntaxHighlighting, HighlightStyle, foldService } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { stex } from '@codemirror/legacy-modes/mode/stex'
import { setDiagnostics } from '@codemirror/lint'
import type { CompletionContext } from '@codemirror/autocomplete'
import { Quote, Languages, Crosshair, Sigma } from 'lucide'
import { button, popover, get, set, run, type Reference } from './ui'

const tex = StreamLanguage.define(stex)
const colors = HighlightStyle.define([
  {
    tag: [tags.keyword, tags.tagName, tags.atom, tags.name, tags.special(tags.variableName)],
    color: 'light-dark(#224fc9,#93baff)',
  },
  { tag: [tags.string, tags.attributeName], color: 'light-dark(#057462,#7fddbf)' },
  { tag: tags.comment, color: 'light-dark(#61815c,#a1bb92)', fontStyle: 'italic' },
])
const changed = StateEffect.define<number[]>()
const marks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    const effect = tr.effects.find((e) => e.is(changed))
    if (!effect) return tr.docChanged ? Decoration.none : value
    return Decoration.set(
      (effect.value as number[])
        .filter((n) => n > 0 && n <= tr.newDoc.lines)
        .map((n) => Decoration.line({ class: 'cm-highlight-change' }).range(tr.newDoc.line(n).from)),
      true,
    )
  },
  provide: (f) => EditorView.decorations.from(f),
})
const commands =
  'section subsection subsubsection chapter paragraph textbf textit emph label ref eqref cite citep citet url footnote caption includegraphics input include usepackage documentclass frac sqrt title author'.split(
    ' ',
  )
const environments = 'equation align figure table itemize enumerate abstract center tabular'.split(' ')
const folds = foldService.of((state, from, end) => {
  const match = /^\s*\\(section|subsection|chapter|begin)\*?\{([^{}]+)\}/.exec(state.sliceDoc(from, end))
  if (!match) return null
  for (let n = state.doc.lineAt(from).number + 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n)
    if (
      match[1] === 'begin'
        ? line.text.trim().startsWith('\\end{' + match[2] + '}')
        : /^\\(?:chapter|section|subsection|end\{document)/.test(line.text.trim())
    ) {
      return line.from > end + 1 ? { from: end, to: line.from - 1 } : null
    }
  }
  return null
})
export const latexMode = [tex, folds, syntaxHighlighting(colors), EditorView.lineWrapping]

type Hooks = {
  edited: () => void
  quote: (r: Reference) => void
  translate: (s: string, r: DOMRect) => void
  locate: (line: number, column: number) => void
  save: () => Promise<void>
  build: () => void
  formula: () => void
  references: () => string[]
}
export function createEditor(root: HTMLElement, host: HTMLElement, uid: string, hooks: Hooks) {
  const edit = new Compartment()
  let current = '',
    locked = false,
    pop: HTMLElement | undefined
  const cache = new Map<string, { state: EditorState; scroll: number }>()
  function complete(ctx: CompletionContext) {
    const cited = ctx.matchBefore(/\\(?:cite\w*|ref|eqref)\{[^{}]*$/)
    if (cited) {
      const labels = Array.from(ctx.state.sliceDoc().matchAll(/\\label\{([^{}]+)\}/g), (m) => m[1])
      return {
        from: cited.from + Math.max(cited.text.lastIndexOf('{'), cited.text.lastIndexOf(',')) + 1,
        options: (cited.text.startsWith('\\cite') ? hooks.references() : labels).map((label) => ({
          label,
          type: 'reference',
        })),
      }
    }
    const m = ctx.matchBefore(/\\[a-zA-Z]*$/)
    if (!m) return null
    return {
      from: m.from,
      options: [
        ...commands.map((c) => ({ label: '\\' + c, apply: '\\' + c + '{}', type: 'function' })),
        ...environments.map((c) => ({
          label: '\\begin{' + c + '}',
          apply: '\\begin{' + c + '}\n\n\\end{' + c + '}',
          type: 'class',
        })),
      ],
    }
  }
  const extensions = [
    basicSetup,
    latexMode,
    tex.data.of({ autocomplete: complete }),
    marks,
    edit.of(EditorState.readOnly.of(false)),
    EditorView.contentAttributes.of({ 'aria-label': 'LaTeX 源码', spellcheck: 'false' }),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) hooks.edited()
      if (update.selectionSet || update.docChanged) pop?.remove()
    }),
    Prec.highest(
      keymap.of([
        {
          key: 'Mod-s',
          run: () => {
            run(hooks.save)
            return true
          },
        },
        {
          key: 'Mod-Enter',
          run: () => {
            hooks.build()
            return true
          },
        },
      ]),
    ),
  ]
  const view = new EditorView({ parent: host, extensions })
  function remember() {
    if (!current) return
    const pos = { scroll: view.scrollDOM.scrollTop, cursor: view.state.selection.main.head }
    set(uid + '.pos.' + current, pos)
    cache.set(current, { state: view.state, scroll: pos.scroll })
  }
  function lock(value: boolean) {
    locked = value
    view.dispatch({ effects: edit.reconfigure(EditorState.readOnly.of(value)) })
  }
  function hide() {
    remember()
    pop?.remove()
    current = ''
    host.hidden = true
  }
  function show(path: string, text: string) {
    remember()
    pop?.remove()
    host.hidden = false
    current = path
    const pos = get(uid + '.pos.' + path, { scroll: 0, cursor: 0 })
    const last = cache.get(path)
    const reused = last?.state.doc.toString() === text
    const state = reused
      ? last.state
      : EditorState.create({ doc: text, extensions, selection: { anchor: Math.min(pos.cursor, text.length) } })
    view.setState(state)
    lock(locked)
    requestAnimationFrame(() => {
      if (path === current) view.scrollDOM.scrollTop = reused ? last.scroll : pos.scroll
    })
  }
  function jump(line: number, column = 1, focus = true) {
    const l = view.state.doc.line(Math.max(1, Math.min(line, view.state.doc.lines)))
    const anchor = Math.min(l.to, l.from + Math.max(0, column - 1))
    view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: 'center' }) })
    if (focus) view.focus()
  }
  function selection() {
    const { from, to } = view.state.selection.main
    const selected = view.state.sliceDoc(from, to)
    return {
      text: selected,
      path: current,
      start: view.state.doc.lineAt(from).number,
      end: view.state.doc.lineAt(Math.max(from, to - 1)).number,
      column: from - view.state.doc.lineAt(from).from + 1,
    }
  }
  function operation(fn: (text: string, replace: (s: string) => void) => unknown) {
    if (locked || !current) return
    const snapshot = view.state.doc,
      file = current,
      { from, to } = view.state.selection.main
    return fn(view.state.sliceDoc(from, to), (s) => {
      if (locked || file !== current || view.state.doc !== snapshot)
        throw new Error('文件或选区已更改，请重新选择。')
      view.dispatch({
        changes: { from, to, insert: s },
        selection: { anchor: from + s.length },
        scrollIntoView: true,
      })
      view.focus()
    })
  }
  function selected() {
    pop?.remove()
    const ref = selection()
    if (!ref.text.trim() || !current || locked) return
    const point = view.coordsAtPos(view.state.selection.main.to)
    if (!point) return
    const rect = new DOMRect(point.left, point.top, 40, point.bottom - point.top)
    pop = popover(root, rect, 'ww-row')
    pop.append(
      button(
        '引用',
        Quote,
        () => {
          pop?.remove()
          hooks.quote(ref)
        },
        true,
        'ww-confirm',
      ),
      button(
        '翻译',
        Languages,
        () => {
          pop?.remove()
          hooks.translate(ref.text, rect)
        },
        true,
      ),
      button('定位 PDF', Crosshair, () => {
        pop?.remove()
        hooks.locate(ref.start, ref.column)
      }),
      button('编辑选中公式', Sigma, () => {
        pop?.remove()
        hooks.formula()
      }),
    )
  }
  host.onpointerup = () => requestAnimationFrame(selected)
  host.onkeyup = (e) => {
    if (e.key === 'Shift') selected()
  }
  function diagnose(issues: { path: string; line: number; message: string }[]) {
    view.dispatch(
      setDiagnostics(
        view.state,
        issues
          .filter((x) => x.path === current && x.line > 0 && x.line <= view.state.doc.lines)
          .map((x) => {
            const { from, to } = view.state.doc.line(x.line)
            return { from, to, message: x.message, severity: 'error' }
          }),
      ),
    )
  }
  return {
    restore: (text: string) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }),
    show,
    hide,
    empty() {
      hide()
      view.setState(EditorState.create({extensions}))
      lock(true)
    },
    jump,
    lock,
    operation,
    selection,
    diagnose,
    value: () => view.state.doc.toString(),
    mark: (lines: number[]) => view.dispatch({ effects: changed.of(lines) }),
    remember,
    destroy: () => {
      remember()
      view.destroy()
    },
  }
}
