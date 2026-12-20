import type { TourStep } from '../../shared/tour'

export const progressKey = 'yy.tours.v1'
type State = 'active' | 'paused' | 'done' | 'skipped'
export interface RecordEntry {
  state: State
  step?: string
  seen?: string[]
  updates?: boolean
}
type Progress = Record<string, RecordEntry>

function load(): Progress {
  const result: Progress = Object.create(null)
  try {
    const value = JSON.parse(localStorage.getItem(progressKey) || '{}')
    for (const [key, item] of Object.entries(value)) {
      const entry = item as RecordEntry
      if (!entry || !['active','paused','done','skipped'].includes(entry.state)) continue
      result[key] = {state:entry.state, step: typeof entry.step === 'string' ? entry.step : undefined,
        updates:entry.updates === true, seen:Array.isArray(entry.seen) ? entry.seen.filter(id=>typeof id === 'string') : undefined}
    }
  } catch { /* A broken preference should never block startup. */ }
  return result
}

export function progressStore() {
  let data = load()
  let writable = true
  function save(key: string, value: RecordEntry) {
    if (writable) data = load()
    data[key] = value
    persist()
  }
  function persist() {
    try { localStorage.setItem(progressKey, JSON.stringify(data)) }
    catch { writable = false }
  }
  return {
    get:(key: string) => data[key],
    disabled:() => data['@auto']?.state === 'skipped',
    enable:(enabled:boolean) => save('@auto', {state:enabled ? 'done':'skipped'}),
    save,
    reset() { data = Object.create(null); persist() },
    refresh() { if (writable) data = load() },
    newSteps(key:string, steps:TourStep[]) {
      const saved = data[key]
      return saved?.seen && (saved.state === 'done' || saved.updates)
        ? steps.filter(step=>!saved.seen!.includes(step.id)) : []
    },
  }
}
