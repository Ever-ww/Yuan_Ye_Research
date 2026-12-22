/** All target names refer to data-guide attributes in the owning plugin. */
export interface TourStep {
  id: string
  title: string
  body: string
  target?: string | string[]
  // Native events are scoped to the highlighted element. A namespaced
  // completion event may bubble from anywhere within this plugin.
  advance?: string
  skip?: (panel: HTMLElement) => boolean
  action?: { label: string; run: (panel: HTMLElement) => void | Promise<void>; stay?: boolean }
  diagram?: string[]
  next?: string
  // The same step can be reached in another view, for example after a tab
  // change or replaying the guide while a document is already open.
  alternate?: { when: (panel: HTMLElement) => boolean } &
    Partial<Pick<TourStep, 'title' | 'body' | 'target' | 'action' | 'advance' | 'next' | 'diagram'>>
}

export interface TourTopic {
  id: string
  title: string
  steps: TourStep[]
  trigger?: string
}

export interface TourGuide {
  description: string
  steps: TourStep[]
  topics?: TourTopic[]
  setup?: TourStep
  clearDemo?: (panel: HTMLElement) => void
}
