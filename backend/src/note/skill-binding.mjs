import { lstat, mkdir, readdir, realpath, rmdir, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { regularText, replaceGenerated } from './automation-files.mjs'

async function directory(path) {
  const stat = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!stat) return false
  if (!stat.isDirectory() || await realpath(path) !== path) throw Error('unsafe')
  return true
}

// Both descriptors are owned by YY. No browser-supplied skill name or path.
export async function bindNoteSkill({ transport, bot, data, root = join(homedir(), '.orca', 'bots') },
  { name, label, entry, canUpdate }, action) {
  const conflict = { state: 'conflict', hint: '小记的' + label + '路径、同名技能或文件内容有冲突，已保留原文件。' }
  try {
    if (!['status', 'install', 'remove'].includes(action) || !/^[a-z0-9-]+$/.test(name) || !isAbsolute(data) ||
        !bot?.id || bot.name !== '小记' || bot.hostId !== 'local' ||
        typeof bot.folder !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(bot.folder)) return conflict
    const home = resolve(root, bot.folder)
    const skills = join(home, 'skills')
    const folder = join(skills, name)
    const path = join(folder, 'SKILL.md')
    const { own } = await transport.call('bots.skillProjects.scan', { botId: bot.id, repoIds: [] })
    if (!own || !Array.isArray(own.skills) || !Array.isArray(own.agentOnly)) throw Error('scan')
    if (!isAbsolute(own.skillsDir) || resolve(own.skillsDir) !== skills || !await directory(home)) return conflict
    const sameName = row => row.name.toLowerCase() === name
    if (own.agentOnly.some(sameName) ||
        own.skills.some(row => sameName(row) && row.folder !== folder)) return conflict
    const content = await entry(bot, data)
    const hasRoot = await directory(skills)
    if (hasRoot && await directory(folder)) {
      const before = await regularText(path)
      if (before !== content) {
        if (action !== 'install' || !before || !canUpdate?.(before, bot, data)) return conflict
        await replaceGenerated(path, before, content)
        return { state: 'connected', changed: true }
      }
      if (action !== 'remove') return { state: 'connected' }
      // Only remove the exact entry we installed. Never recurse into user files.
      await unlink(path)
      await rmdir(folder).catch(() => {})
      return { state: 'disconnected', changed: true }
    }
    if (own.skills.some(sameName) ||
        (hasRoot && (await readdir(skills)).some(item => item.toLowerCase() === name))) return conflict
    if (action !== 'install') return { state: 'disconnected' }
    if (!hasRoot) await mkdir(skills)
    if (!await directory(skills)) return conflict
    await mkdir(folder)
    if (!await directory(folder)) return conflict
    await writeFile(path, content, { flag: 'wx', mode: 0o600 })
    return { state: 'connected', changed: true }
  } catch (error) {
    if (error.message === 'unsafe' || error.code === 'EEXIST') return conflict
    return { state: 'unavailable', hint: '无法核对小记的' + label + '，请检查 Orca 和技能目录权限。' }
  }
}
