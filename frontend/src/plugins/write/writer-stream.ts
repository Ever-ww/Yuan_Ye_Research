import { request } from './ui'
import type { FileChange } from './writer-diff'
import type { BlockedOn } from './writer-prompt'
import type { WriterPrompt } from './writer-prompt-fields'

export type TaskChanges = {
  files: string[]
  before: string
  revision: string
  counts?: {added: number; removed: number}
  changes?: FileChange[]
}

export type WriterTool = {
  id: string
  name: string
  state: 'running' | 'done' | 'error'
  input?: string
  output?: string
}

export class TaskFailure extends Error {
  constructor(message: string, readonly outcome?: TaskChanges) { super(message) }
}

class LostStream extends Error {
  constructor() { super('YY 与写作服务的连接中断，未重新发送要求。') }
}

type Options = {
  url: string
  body: object
  signal: AbortSignal
  canRecover: () => boolean
  reconnecting: () => void
  preview: (delta:string, snapshot?:boolean) => void
  tool?: (event:WriterTool) => void
  blockedOn?: (reason:BlockedOn, prompt?:WriterPrompt) => void
}

// A retry can only read a receipted turn. Never retry the send URL.
export async function writerReply<T>(options: Options): Promise<T> {
  const {signal, canRecover, reconnecting} = options
  for (let attempt = 0; ; attempt++) {
    const connection = new AbortController()
    const close = () => connection.abort()
    if (signal.aborted) throw new LostStream()
    signal.addEventListener('abort', close, {once:true})
    let timer = 0
    // Heartbeats are sent every 12 seconds, even during long tool calls.
    const heartbeat = () => {
      clearTimeout(timer)
      timer = window.setTimeout(close, 39000)
    }
    try {
      heartbeat()
      const path = options.url + (attempt ? '/recover' : '')
      const response = await request(path,options.body,'POST',connection.signal)
      return await consume<T>(response,options,heartbeat)
    } catch (error) {
      const status = (error as {status?:number})?.status
      const disconnected = connection.signal.aborted || error instanceof LostStream ||
        error instanceof TypeError || (status && [502,503,504].includes(status))
      if (!disconnected || signal.aborted || !canRecover()) throw error
      if (attempt >= 7) throw new LostStream()
      reconnecting()
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort',close)
      close()
    }
    if (attempt) await new Promise(resolve => setTimeout(resolve,Math.min(5000,250 * 2 ** attempt)))
    if (!canRecover()) throw new LostStream()
  }
}

async function consume<T>(response:Response, options:Options, heartbeat:()=>void):Promise<T> {
  if (!response.body || !response.headers.get('content-type')?.includes('application/x-ndjson'))
    throw new LostStream()
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) throw new LostStream()
      heartbeat()
      buffer += part.value
      const lines = buffer.split('\n')
      buffer = lines.pop()!
      for (const line of lines) {
        let frame
        try { frame = JSON.parse(line) } catch { throw new LostStream() }
        // The service distinguishes a terminal Agent failure from an expired wait window.
        if (typeof frame?.error === 'string') {
          // An empty verified diff is distinct from an error with no final receipt.
          const closed = Array.isArray(frame.files) &&
            typeof frame.before === 'string' && typeof frame.revision === 'string'
          throw new TaskFailure(frame.error, closed ? frame : undefined)
        }
        if (frame?.done === true && typeof frame.text === 'string' && Array.isArray(frame.files))
          return frame as T
        const tool = frame?.tool
        if (tool && typeof tool.id === 'string' && typeof tool.name === 'string' &&
            ['running','done','error'].includes(tool.state)) {
          options.tool?.(tool)
          if (frame.delta === undefined) continue
        }
        if (typeof frame?.delta !== 'string') throw new LostStream()
        if (frame.recovering) options.reconnecting()
        if (['permission','question',''].includes(frame.blockedOn)) options.blockedOn?.(frame.blockedOn, frame.prompt)
        if (frame.delta || frame.snapshot) options.preview(frame.delta, frame.snapshot === true)
      }
    }
  } finally {
    reader.releaseLock()
  }
}
