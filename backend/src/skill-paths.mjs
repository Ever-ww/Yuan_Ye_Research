import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export function notePath(env = process.env) {
  const base = env.LOCALAPPDATA || join(homedir(), '.local', 'share')
  return resolve(env.YY_NOTE_DATA || join(base, 'YY-Research', 'Note'))
}

// Isolated service profiles should never silently discover the everyday vault.
export function noteReader(root, env = process.env) {
  if (!root && !env.YY_NOTE_DATA && (env.YY_READ_DATA || env.YY_WRITE_DATA || env.YY_SHARED_SKILLS_DATA || env.YY_SKILLS_DATA))
    return undefined
  return { name:'yy-note-read', vault:root || notePath(env),
    file:fileURLToPath(new URL('./yy/skills/yy-note-read/SKILL.md',import.meta.url)) }
}

// An isolated Write or Skills workspace must never migrate the user's default library.
export function skillPaths(env = process.env) {
  const base = join(env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'YY-Research')
  const skills = resolve(env.YY_SKILLS_DATA || (env.YY_WRITE_DATA ? join(env.YY_WRITE_DATA, 'yy-skills') : join(base, 'Skills')))
  const write = resolve(env.YY_WRITE_DATA || (env.YY_SKILLS_DATA ? join(skills, 'write') : join(base, 'Write')))
  return { skills, write, library: resolve(env.YY_SHARED_SKILLS_DATA || join(skills, 'library')) }
}
