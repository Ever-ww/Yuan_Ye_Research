/** All target names refer to data-guide attributes in the owning plugin. */
export interface TourStep {
  id: string
  title: string
  body: string
  target?: string | string[]
  side?: 'left' | 'right' | 'top' | 'bottom'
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
    Partial<Pick<TourStep, 'title' | 'body' | 'target' | 'action' | 'advance' | 'next' | 'diagram' | 'side'>>
}

export interface TourTopic {
  id: string
  title: string
  steps: TourStep[]
  trigger?: string
  practice?: TourGuide['practice']
}

export interface TourGuide {
  description: string
  steps: TourStep[]
  practice?: (panel: HTMLElement, signal: AbortSignal, pause: () => void) => TourPractice | Promise<TourPractice>
  topics?: TourTopic[]
  setup?: TourStep
  clearDemo?: (panel: HTMLElement) => void
}

/** A single basic tour, including jumps from progress or the updates list. */
export interface TourPractice {
  show(stepId: string, signal: AbortSignal): void | Promise<void>
  dispose(): void
}

/** Keep live editors and cross-origin frames mounted, without exposing their
 * controls to clicks, keyboard navigation or the guide's target lookup. */
export function practiceLayer(panel: HTMLElement) {
  const layer = document.createElement('div')
  layer.className = 'yy-tour-practice'
  layer.setAttribute('aria-label', '入门引导示例')
  const blocked = new Set<HTMLElement>()
  const sync = () => {
    if (layer.parentElement !== panel) {
      observer.disconnect()
      for (const child of blocked) child.inert = false
      return
    }
    for (const child of panel.children) {
      if (child instanceof HTMLElement && child !== layer && !child.inert) {
        child.inert = true
        blocked.add(child)
      }
    }
  }
  const observer = new MutationObserver(sync)
  panel.append(layer)
  observer.observe(panel,{childList:true})
  sync()
  return layer
}
