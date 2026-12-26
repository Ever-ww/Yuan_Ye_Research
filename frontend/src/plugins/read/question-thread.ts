import type { annotations, Group, HighlightColor } from './annotation-store'

export type QuestionAction = 'send' | 'retry' | 'regenerate' | 'recover'
type Pending = {
  question: string; preview: string; controller?: AbortController; error?: string; sourceId?: string
  recovering?: boolean; reset?: boolean
}

// Each selection owns its draft, history cursor and in-flight request. Switching
// the visible selection never changes where an incoming chunk is delivered.
export class QuestionThread {
  draft = ''
  pending?: Pending
  page: number
  group: Group
  saving = false
  private readonly api: ReturnType<typeof annotations>
  private readonly signal: AbortSignal
  private readonly change: (thread: QuestionThread, partial?: boolean) => void

  constructor(group: Group, api: ReturnType<typeof annotations>, signal: AbortSignal,
    change: (thread: QuestionThread, partial?: boolean) => void) {
    this.api = api
    this.signal = signal
    this.group = group
    this.page = Math.max(0, group.answers.length - 1)
    this.change = change
  }
  get count() { return this.group.answers.length + (this.pending ? 1 : 0) }
  get busy() { return !!this.pending?.controller || this.saving }
  get answer() { return this.group.answers[this.page] }
  get preview() { return this.answer ? undefined : this.pending }

  private async save(task: () => Promise<Group | null>) {
    if (this.busy) return
    this.saving = true
    try {
      this.group = await task() ?? { ...this.group, highlighted: false, answers: [] }
      this.page = Math.max(0, Math.min(this.page, this.count - 1))
    } finally {
      this.saving = false
      if (!this.signal.aborted) this.change(this)
    }
  }

  highlight(color?: HighlightColor) {
    return this.save(() => this.api.highlight(this.group, color !== undefined, color))
  }
  remove(all: boolean) {
    const answer = this.answer
    if (!answer) return
    return this.save(async () => {
      const group = await this.api.remove(this.group.id, all ? undefined : answer.id)
      if (all) this.pending = undefined
      return group
    })
  }
  stop() { this.pending?.controller?.abort() }
  discard() {
    if (!this.pending?.error || this.busy) return
    const source = this.group.answers.findIndex(item => item.id === this.pending?.sourceId)
    this.pending = undefined
    this.page = source < 0 ? Math.max(0, this.count - 1) : source
    this.change(this)
  }

  async resetChat(revision: string) {
    const failed = this.preview
    if (!failed?.error || failed.reset || this.busy || this.signal.aborted) return
    this.saving = true
    this.change(this)
    try {
      await this.api.resetChat(revision)
      failed.reset = true
      failed.error = '已重置当前论文的小释会话。下次提问将新建会话。'
    } catch (error) {
      failed.error = (error as Error).message
    } finally {
      this.saving = false
      if (!this.signal.aborted) this.change(this)
    }
  }

  async send(action: QuestionAction, revision: string) {
    if (this.busy || this.signal.aborted) return
    // Resolve the page before moving to the new turn. A retry or regeneration
    // never consumes the user's draft, even when it came from an older page.
    const source = action === 'regenerate' ? this.answer : undefined
    const recovering = action === 'recover'
    const failed = (action === 'retry' || recovering) && this.preview?.error ? this.preview : undefined
    if (recovering && failed?.reset) return
    const question = action === 'send' ? this.draft.trim() : source?.question ?? failed?.question
    if (!question) return
    const controller = new AbortController()
    const stop = () => controller.abort()
    this.signal.addEventListener('abort', stop, { once: true })
    const turn: Pending = { question, preview: '', controller, sourceId: source?.id ?? failed?.sourceId, recovering }
    this.pending = turn
    if (action === 'send') this.draft = ''
    this.page = this.group.answers.length
    this.change(this)
    try {
      const group = await this.api.ask(this.group, question, revision, controller.signal, chunk => {
        turn.preview += chunk
        this.change(this, true)
      }, recovering)
      const previous = this.answer
      this.group = group
      this.pending = undefined
      const index = previous ? group.answers.findIndex(item => item.id === previous.id) : -1
      this.page = index < 0 ? group.answers.length - 1 : index
    } catch (error) {
      if (recovering && !turn.preview) turn.preview = failed?.preview ?? ''
      turn.error = controller.signal.aborted ? '已停止显示，后台状态以 Orca 为准。' : (error as Error).message
      turn.controller = undefined
    } finally {
      this.signal.removeEventListener('abort', stop)
      if (!this.signal.aborted) this.change(this)
    }
  }
}
