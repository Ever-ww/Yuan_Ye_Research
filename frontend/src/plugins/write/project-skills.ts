import { Folder } from 'lucide'
import { api, ask, button, dialog, div, el, icon, pathOf, run, select, type Project } from './ui'
import { inspect, libraryPath, noSkills, riskNotice, skillInfo, skillSearch, type Skill } from './skill-view'

type Installed = Skill & { enabled: boolean }

function skillUsage(active: Skill[]) {
  const bytes = active.reduce((n, s) => n + (s.instructionBytes ?? new TextEncoder().encode(s.text).length), 0)
  const summary = `已启用 ${active.length}/12 项 · 技能说明 ${Math.ceil(bytes / 1024)}/128 KiB`
  return { summary, excess: active.length > 12 || bytes > 128 * 1024 }
}

export async function enabledSkills(id: string) {
  const active = (await api<Installed[]>(pathOf(id) + '/skills')).filter(s => s.enabled)
  const { summary, excess } = skillUsage(active)
  if (excess) throw Error(summary + '。请在顶部 Skills 中关闭部分技能后再发送。')
  return active.map(s => s.name)
}

export async function projectSkills(project: Project) {
  const base = pathOf(project.id) + '/skills'
  const { body, foot, close, d } = dialog('项目 Skills', 'ww-skills ww-skill-picker')
  const usage = el('small')
  usage.setAttribute('role', 'status')
  const heading = div('ww-skill-heading', el('strong', '', '本机技能库'), usage)
  heading.dataset.guide = 'write-skill-picker'
  const state = el('small', '', '正在读取技能…')
  const list = div('ww-list')
  const desc = el('small', 'ww-grow', '仅对「' + project.name + '」生效，选择后自动保存。')
  desc.title = project.name
  body.append(heading, div('ww-skill-scroll', state, list))
  foot.append(icon(Folder), desc, button('关闭', undefined, close))

  let warning = ''
  const data = await Promise.all([
    api<Installed[]>(base),
    api<Skill[]>(libraryPath).catch((error: Error) => {
      warning = '本机技能库暂不可用。' + error.message
      return []
    }),
  ]).catch((error: Error) => {
    state.textContent = error.message
  })
  if (!d.open || !data) return
  const [installed, library] = data
  state.textContent = warning
  const current = new Map(installed.map(s => [s.name, s]))
  const choices = new Map<string, Skill[]>()
  for (const s of [...library, ...installed]) {
    const versions = choices.get(s.name) ?? []
    if (!versions.some(v => v.version === s.version)) versions.push(s)
    choices.set(s.name, versions)
  }
  if (!choices.size) {
    if (!warning) list.append(noSkills('请先到项目库或「设置 → Write」中点击「管理 Skills」。'))
    return
  }

  const active = () => [...current.values()].filter(s => s.enabled)
  function count() {
    const { summary, excess } = skillUsage(active())
    usage.classList.toggle('ww-skill-excess', excess)
    usage.textContent = summary + (excess ? '，请关闭部分技能后再发送。' : '')
  }
  count()
  heading.after(riskNotice())
  if (choices.size > 5) skillSearch(list)
  let busy = false
  for (const [name, versions] of choices) {
    let selected: Skill = current.get(name) ?? versions[0]
    const row = div('ww-row ww-skill-record')
    const version = select(name + ' 版本', versions.map(s => [s.version, s.version.slice(0, 8)]), selected.version)
    const preview = button('预览', undefined, () => inspect(selected))
    const toggle = button(name, undefined, () => save(selected, !current.get(name)?.enabled), false, 'plugin-toggle')
    toggle.replaceChildren(el('span', 'switch-thumb'))
    toggle.setAttribute('role', 'switch')
    const info = div('ww-grow')
    row.append(info)
    if (versions.length > 1) row.append(version)
    row.append(preview, toggle)
    list.append(row)
    version.onchange = () => run(() => save(versions[version.selectedIndex], !!current.get(name)?.enabled))

    function update() {
      const enabled = !!current.get(name)?.enabled
      info.replaceChildren(skillInfo(selected, false))
      version.value = selected.version
      toggle.setAttribute('aria-checked', String(enabled))
      toggle.title = (enabled ? '停用 ' : '启用 ') + name
    }
    update()

    async function save(next: Skill, enable: boolean) {
      const previous = current.get(name)
      if (busy) return update()
      if (!previous && !enable) {
        // The version picker is local until this project opts in.
        selected = next
        return update()
      }
      busy = true
      list.setAttribute('aria-busy', 'true')
      try {
        if (enable) {
          const usage = skillUsage([...active().filter(s => s.name !== name), next])
          if (usage.excess) throw Error('每个项目最多启用 12 项技能，说明合计不能超过 128 KiB。请先关闭部分技能。')
        }
        if (previous && previous.version === next.version) {
          await api(base + '/manage', { action: enable ? 'enable' : 'disable', name, version: next.version })
        } else {
          if (previous && !await ask('切换 ' + name + ' 版本', null,
            `将当前项目的版本 ${previous.version.slice(0, 8)} 切换为 ${next.version.slice(0, 8)}，保留启用状态。`, '切换')) return
          await api(base + '/reuse', { name, version: next.version, replace: previous?.version })
        }
        selected = next
        current.set(name, { ...next, enabled: enable })
        count()
      } finally {
        update()
        busy = false
        list.removeAttribute('aria-busy')
      }
    }
  }
}
