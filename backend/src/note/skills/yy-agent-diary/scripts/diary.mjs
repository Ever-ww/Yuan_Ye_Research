import { createHash } from 'node:crypto'
import { readdir, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { guideError, journal, loadNoteGuide, localDate, nextDate, regularText, replaceGenerated,
  validDate, vaultFolder } from '../../../automation-files.mjs'
import { readDiaryHistory } from '../../../diary-history.mjs'
import { localNoteBot, localOrca } from '../../../agent-orca.mjs'
import { createDiaryCron } from '../../../diary-cron.mjs'
import { diaryPrompt } from '../../../diary-prompt.mjs'

const marker = '<!-- YY:Agent日记 -->'
const endMarker = '<!-- /YY:Agent日记 -->'
function owned(text) {
  const lines = text?.replaceAll('\r\n', '\n').split('\n') ?? []
  const yamlEnd = lines.indexOf('---', 1)
  const start = lines.indexOf(marker), end = lines.indexOf(endMarker)
  if (lines[0] !== '---' || yamlEnd <= 1 || start <= yamlEnd || end <= start ||
      start !== lines.lastIndexOf(marker) || end !== lines.lastIndexOf(endMarker)) return null
  return lines.slice(1, yamlEnd).join('\n')
}
const folder = data => vaultFolder(data, '个人笔记', 'Agent日记')
const checksum = text => createHash('sha256').update(text).digest('hex')

async function datedFiles(root) {
  const byDate = new Map()
  for (const name of await readdir(root)) {
    const date = name.slice(0, 10)
    if (!validDate(date) || !/^(?: · [^<>:"/\\|?*#\[\]\x00-\x1f]+)?\.md$/i.test(name.slice(10))) continue
    // A manual copy with the same date is a conflict. Never choose arbitrarily.
    byDate.set(date, byDate.has(date) ? null : name)
  }
  return byDate
}

export async function diaryPlan(data, start, today = localDate()) {
  if (!validDate(start) || !validDate(today) || start > today) throw Error('date')
  const root = await folder(data)
  const files = await datedFiles(root)
  const existing = {}
  const pending = [], protectedDates = []
  for (let date = start; date <= today; date = nextDate(date)) {
    const name = files.get(date)
    if (name === undefined) { pending.push(date); continue }
    if (name === null) { protectedDates.push(date); continue }
    const content = await regularText(join(root, name))
    const meta = owned(content)
    if (!meta) { protectedDates.push(date); continue }
    if (date === today || /^status:\s*["']?(?:待补全|待收尾)["']?\s*$/m.test(meta)) {
      pending.push(date)
      existing[date] = name
    }
  }
  return { root, today, pending, protectedDates, ...(Object.keys(existing).length && { existing }) }
}

// The index only describes files that actually exist. Preserve user additions
// outside the generated list and refuse to overwrite a changed list.
export async function diaryIndex(data) {
  const root = await folder(data)
  const path = join(root, 'index.md')
  const before = await regularText(path)
  const rows = []
  const files = await datedFiles(root)
  for (const date of [...files.keys()].sort().reverse()) {
    const name = files.get(date)
    if (!name) continue
    const text = await regularText(join(root, name))
    if (!owned(text)) continue
    const title = (text.match(/^# (.+)$/m)?.[1] ?? '').replaceAll(date, '').replace(/^[ ·—-]+/, '')
      .replace(/[\x00-\x1f<>\[\]|`\\]/g, '').slice(0, 110)
    rows.push('- [[个人笔记/Agent日记/' + name.slice(0, -3) + '|' + date + ']]' + (title ? ' · ' + title : ''))
  }
  const list = rows.join('\n') || '尚无日记。'
  const block = '<!-- YY:diary-index ' + checksum(list) + ' -->\n' + list + '\n<!-- /YY:diary-index -->'
  let output
  if (before === null) {
    output = ['---', 'title: "Agent 日记索引"', 'type: "个人笔记"', 'domain: "科研管理"',
      'tags: [科研日记, 索引]', 'created: "' + new Date().toISOString() + '"', 'status: "使用中"',
      'source: "YY-Research"', '---', '', '# Agent 日记', '', block, ''].join('\n')
  } else {
    const match = before.match(/<!-- YY:diary-index ([0-9a-f]{64}) -->\r?\n([\s\S]*?)\r?\n<!-- \/YY:diary-index -->/)
    if (!match || checksum(match[2].replaceAll('\r\n', '\n')) !== match[1]) return { conflict: true }
    output = before.replace(match[0], () => block)
  }
  await replaceGenerated(path, before, output)
  return { indexed: rows.length }
}

export async function evidence(transport, date, offset = 0) {
  if (!validDate(date) || !Number.isSafeInteger(offset) || offset < 0) throw Error('date')
  const { entries, complete, issues } = await readDiaryHistory(transport, date)
  const page = []
  let size = 0
  for (const row of entries.slice(offset)) {
    size += JSON.stringify(row).length
    if (size > 16000 && page.length) break
    page.push(row)
  }
  const end = offset + page.length
  return { date, complete, issues, total: entries.length, offset, entries: page,
    next: end < entries.length ? end : null }
}

async function main(args) {
  const manual = args[0] === '--today'
  const [action, vault, ...params] = args.slice(manual ? 1 : 0)
  const data = await realpath(vault)
  const config = await journal(data, 'automations', {}).read()
  const today = localDate()
  if (config.enabled !== true || !validDate(config.start) || config.start > today) throw Error('disabled')
  const start = manual ? today : config.start
  if (action === 'plan') {
    if (params.length && (params.length !== 1 || params[0] !== '--recheck')) throw Error('unsupported')
    // The cron prompt is part of Orca's task identity. Supply current rules
    // only in the first scheduled tool result, never in scheduler state.
    const guide = await loadNoteGuide(data)
    const plan = await diaryPlan(data, start, today)
    return manual || params[0] === '--recheck' ? plan : { guide, ...plan }
  }
  const [date, offset] = params
  if (action === 'day' && validDate(date) && date >= start && date <= today) {
    const transport = await localOrca()
    const bot = await localNoteBot(transport)
    if (bot.id !== config.diaryBot) throw Error('disabled')
    // An old conversation may still remember this script after the switch is off.
    const cron = createDiaryCron({ prompt: diaryPrompt(data) })
    const current = await cron.status({ transport, bot })
    if (current.state !== 'ready' || !current.enabled) throw Error('disabled')
    return evidence(transport, date, Number(offset ?? 0))
  }
  if (action === 'finish') {
    const indexed = await diaryIndex(data)
    // Note may be closed while Orca runs. The vault is also reconciled on
    // its next startup. No note content or address comes from the model.
    try {
      const res = await fetch('http://127.0.0.1:6772/api/notes?refresh=true', {
        redirect: 'error', signal: AbortSignal.timeout(5000),
      })
      await res.body?.cancel()
      indexed.refreshed = res.ok
    } catch { indexed.refreshed = false }
    return indexed
  }
  throw Error('unsupported')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(output => process.stdout.write(JSON.stringify(output) + '\n')).catch(error => {
    console.error(error?.code === 'NOTE_GUIDE_UNAVAILABLE' ? guideError
      : '无法完整核对本机 Orca 历史或日记目录。请保留现有内容并稍后补记。')
    process.exitCode = 1
  })
}
