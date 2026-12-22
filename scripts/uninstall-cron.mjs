import { notePath } from '../backend/src/skill-paths.mjs'
import { uninstallDiary } from '../backend/src/note/diary-cron.mjs'

// Launch with this install's own Node. No task ids, paths or RPC parameters
// are accepted from the caller. This tool never starts a service or a Bot.
const codes = { absent: 0, removed: 0, ready: 10, unavailable: 11, conflict: 12, busy: 13, unknown: 14, partial: 15 }
const mode = process.argv[2]
if (process.argv.length !== 3 || !['--check', '--remove'].includes(mode)) {
  process.exitCode = 2
} else {
  if (mode === '--check') process.env.YY_LOG_LEVEL = 'off'
  const remove = mode === '--remove'
  const result = await uninstallDiary({ data: notePath(), remove }).catch(() => remove ? 'unknown' : 'unavailable')
  console.log(result)
  process.exitCode = codes[result]
}
