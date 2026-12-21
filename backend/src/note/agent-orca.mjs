import { sideChat } from '../orca/side-chat.mjs'

const chat = sideChat('小记', 'note')
export const { localBot: localNoteBot, commands: noteCommands } = chat

// Isolated installations and packaging tests must not subscribe the desktop Bot
// to a temporary library or modify the owner's existing Orca automations.
export async function localOrca() {
  if (process.env.YY_NOTE_ORCA_DISABLED === '1') throw Error('disabled')
  return chat.localOrca()
}

export function noteCatalog(transport, ensureMarkdown) {
  return chat.catalog(transport, ensureMarkdown && (async (ctx, check) => {
    const markdown = await ensureMarkdown(ctx, check)
    return markdown && { markdown }
  }))
}

export function noteTurn(transport, data, conversation, prompt, job) {
  job.initialize = job.ensureMarkdown
  return chat.turn(transport, data, conversation, prompt, job)
}
