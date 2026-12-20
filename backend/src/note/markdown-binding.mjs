import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { regularText } from './automation-files.mjs'
import { bindNoteSkill } from './skill-binding.mjs'

const name = 'notediscovery-markdown'
const label = 'NoteDiscovery-markdown'
const source = join(import.meta.dirname, 'skills', name, 'SKILL.md')

// The Bot gets a self-contained copy. A different Bot, another vault, and
// manual edits all invalidate our ownership check on the next upgrade.
function stamped(body, bot, data) {
  const digest = createHash('sha256').update(JSON.stringify([bot.id, data, body])).digest('hex')
  return body + '\n<!-- YY:notediscovery-markdown:v1 ' + digest + ' -->\n'
}

async function entry(bot, data) {
  const text = (await regularText(source))?.replaceAll('\r\n', '\n')
  if (!text?.startsWith('---\nname: ' + name + '\n') || !text.includes('\n# ' + label + '\n'))
    throw Error('invalid-skill')
  const body = text.replace('name: ' + name, 'name: ' + label)
    .replace('\n# ' + label + '\n', () => '\n# ' + label + '\n\nYY 笔记库根目录为 ' + JSON.stringify(data) + '。\n')
  return stamped(body, bot, data)
}

function canUpdate(before, bot, data) {
  const marker = before.lastIndexOf('\n<!-- YY:notediscovery-markdown:v1 ')
  return marker > 0 && stamped(before.slice(0, marker), bot, data) === before
}

export function createMarkdownInstaller(data, root) {
  let current
  const pending = new Map()
  return async ({ transport, bot }, refresh = false) => {
    const key = JSON.stringify([bot.id, bot.folder])
    if (!refresh && current?.key === key && !pending.has(key)) return current.result
    if (!pending.has(key)) {
      const task = bindNoteSkill({ transport, bot, data, root }, { name, label, entry, canUpdate }, 'install')
        .then(({ state, hint }) => {
          const result = { state, ...(hint && { hint }) }
          current = state === 'connected' ? { key, result } : undefined
          return result
        }).finally(() => pending.delete(key))
      pending.set(key, task)
    }
    return pending.get(key)
  }
}
