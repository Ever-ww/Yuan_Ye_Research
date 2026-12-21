import { GitBranch, Library, Upload, Trash2, RefreshCw } from 'lucide'
import { reviewButton } from '../../shared/skill-review'
import { skillRights } from '../../shared/skill-rights'
import { recommendations, skillsApi, type Recommendation } from './skill-sources'
import { inspect, libraryPath as base, noSkills, riskNotice, skillInfo, skillSearch, type ReadFile, type Skill } from './skill-view'
import {
  api,
  ask,
  button,
  div,
  el,
  field,
  dialog,
  link,
  icon,
  form,
  run,
  notify,
} from './ui'

type Item = { path: string; name: string }
type Batch = { token: string; items: Item[] }
type ImportRequest = <T>(path: string, data: object) => Promise<T>

// Keep the entire preview and download in the service that issued the ticket.
// Catalog IDs pin recommended imports to the curated subset and commit.
const marketplace: ImportRequest = (path, data) => skillsApi('library/' + path, data)
const manual: ImportRequest = (path, data) => api(base + '/' + path, data)

export function skillManagerButton(cls = '') {
  const open = button('管理 Skills', Library, manageSkills, true, cls)
  open.setAttribute('aria-haspopup', 'dialog')
  return open
}

function manageSkills() {
  const { body, foot, close, d } = dialog('管理 Skills', 'ww-skills')
  const installedBtn = button('已安装', undefined, list)
  const github = button('从 GitHub 导入', GitBranch, recommend, true)
  const local = button('本地上传', Upload, () => change(local), true)
  const pages = [installedBtn, github, local]
  const tabs = div('ww-row ww-skill-tabs', ...pages)
  tabs.setAttribute('role', 'group')
  tabs.setAttribute('aria-label', '技能来源')
  tabs.onkeydown = (event) => {
    const index = pages.indexOf(event.target as HTMLButtonElement)
    if (index < 0 || !['ArrowRight', 'ArrowLeft'].includes(event.key)) return
    event.preventDefault()
    const next = pages[(index + (event.key === 'ArrowRight' ? 1 : -1) + pages.length) % pages.length]
    next.focus()
    next.click()
  }
  const upload = el('input')
  upload.type = 'file'
  upload.accept = '.zip,.md'
  upload.hidden = true
  const drop = button('选择技能文件', Upload, undefined, false, 'ww-skill-drop')
  const dropTitle = el('strong')
  const dropHint = el('span')
  drop.append(dropTitle, dropHint)
  drop.onclick = () => upload.click()
  const content = div('ww-list')
  const desc = el('small', 'ww-grow', '本机技能库 · 安装后可在各项目的 Skills 中启用。')
  const confirm = button('安装所选', undefined, install, false, 'primary')
  const url = field('https://github.com/作者/仓库'),
    branch = field('分支或版本')
  url.className = 'ww-grow'
  branch.style.width = '112px'
  const controls = div(
    'ww-row wrap',
    url,
    branch,
    button('读取', undefined, () => readRepository(), false, 'outline'),
  )
  const note = el('small', '', '同名技能可保留多个版本。安装或更新不会改变项目已选的版本。')
  const state = el('small')
  state.setAttribute('role', 'status')
  const scroll = div('ww-skill-scroll', controls, upload, drop, note, state, content)
  const risk = riskNotice()
  body.append(tabs, risk, scroll)
  foot.append(icon(Library), desc, button('关闭', undefined, close), confirm)
  let installing = false
  let installed: Skill[] = [],
    seq = 0,
    batch: (Batch & { request: ImportRequest }) | undefined
  let listing: AbortController | undefined, suggestion: Recommendation | undefined
  const selected = new Map<string, Skill>()
  function reset() {
    seq++
    listing?.abort()
    if (batch?.request === marketplace) void marketplace('cancel', { token: batch.token }).catch(() => {})
    batch = undefined
    suggestion = undefined
    selected.clear()
  }
  d.addEventListener('close', reset)
  function change(active: HTMLButtonElement) {
    reset()
    scroll.scrollTop = 0
    controls.hidden = active !== github
    drop.hidden = active !== local
    drop.classList.remove('dragging', 'compact')
    dropTitle.textContent = '拖入 SKILL.md 或技能 ZIP'
    dropHint.textContent = '或点击选择文件，最大 24 MB'
    risk.hidden = note.hidden = active === installedBtn
    confirm.hidden = true
    state.textContent = ''
    for (const b of pages) {
      b.classList.toggle('active', b === active)
      b.setAttribute('aria-pressed', String(b === active))
    }
    content.replaceChildren()
    return seq
  }
  async function recommend() {
    const tick = change(github)
    listing = new AbortController()
    state.textContent = '正在读取 Skills 广场推荐…'
    const { items, partial } = await recommendations(listing.signal)
    if (tick !== seq || !d.open) return
    if (!items.length) {
      state.textContent = partial
        ? 'Skills 广场暂不可用，请在插件管理中检查 Skills 服务。仍可输入 GitHub 地址或本地上传。'
        : 'Skills 广场暂无写作相关推荐。可在广场同步索引，或直接输入 GitHub 地址。'
      content.append(button('重新读取推荐', RefreshCw, recommend, true))
      return
    }
    state.textContent = '推荐仓库 · 来自 Skills 广场' + (partial ? ' · 部分分类暂不可用' : '')
    for (const item of items) {
      const { repo, name, stars, category, description } = item
      const root = 'https://github.com/' + repo
      const a = link(name || repo, root)
      a.title = repo
      const score = !stars || stars < 1000 ? String(stars) : (stars / 1000).toFixed(1) + 'k'
      content.append(
        div(
          'ww-row ww-skill-recommendation',
          div('ww-grow', a, el('small', '', [category, repo].filter(Boolean).join(' · ')),
            ...(description ? [el('small', '', description)] : []), skillRights(item, root)),
          ...(stars != null ? [el('small', '', '★ ' + score)] : []),
          button(
            '浏览',
            undefined,
            () => {
              url.value = root
              branch.value = item.seed ? '' : item.branch
              return readRepository(item)
            },
            false,
            'outline',
          ),
        ),
      )
    }
  }
  function readRepository(item = suggestion) {
    const input = { url: url.value.trim(), branch: branch.value.trim() }
    if (!item || input.url !== 'https://github.com/' + item.repo || input.branch !== (item.seed ? '' : item.branch))
      return load(input)
    const pin = item.seed ? {} : { commit: item.commit, catalogId: item.id }
    return load({ ...input, ...pin }, item.path, '', item)
  }
  async function list(initial = false) {
    const tick = change(installedBtn)
    state.textContent = '正在读取已安装的技能…'
    try {
      const records = await api<Skill[]>(base)
      if (tick !== seq || !d.open) return
      installed = records
    } catch (error) {
      if (tick === seq) state.textContent = (error as Error).message
      return
    }
    state.textContent = ''
    if (!installed.length) {
      if (initial) return recommend()
      content.append(noSkills('从 GitHub 导入，或上传本地技能文件。'))
      return
    }
    if (installed.length > 5) skillSearch(content)
    for (const s of installed) {
      const row = div('ww-row ww-skill-record', skillInfo(s), button('查看', undefined, () => inspect(s)))
      if (s.origin.startsWith('https://'))
        row.append(
          button('检查更新', RefreshCw, async () => {
            url.value = s.origin
            branch.value = s.branch
            await load({ url: s.origin, branch: s.branch }, s.path)
          }),
        )
      const remove = button('卸载', Trash2, async () => {
        const detail = '将从本机技能库卸载版本 ' + s.version.slice(0, 8) +
          '，并清理各项目中已停用的同版本副本。仍有项目启用时无法卸载。'
        if (!await ask('卸载 ' + s.name, null, detail, '卸载') || tick !== seq || !d.open) return
        remove.disabled = true
        try {
          await api(base + '/remove', { name: s.name, version: s.version })
          if (tick === seq && d.open) await list()
        } catch (error) {
          if (tick !== seq || !d.open) return
          state.textContent = (error as Error).message
          scroll.scrollTop = 0
          remove.disabled = false
        }
      })
      row.append(remove)
      content.append(row)
    }
  }
  async function load(data: object, preferred = '', filename = '', recommended?: Recommendation) {
    const tick = change(data instanceof FormData ? local : github)
    suggestion = recommended
    const request = recommended ? marketplace : manual
    if (filename) {
      drop.classList.add('compact')
      dropTitle.textContent = filename
      dropHint.textContent = '点击或拖入其他文件'
    }
    state.textContent = '正在读取技能目录…'
    try {
      const [records, source] = await Promise.all([
        api<Skill[]>(base),
        request<Batch>(data instanceof FormData ? 'upload' : 'github', data),
      ])
      if (tick !== seq || !d.open) {
        if (recommended) void marketplace('cancel', { token: source.token }).catch(() => {})
        return
      }
      installed = records
      batch = { ...source, request }
      state.textContent = '发现 ' + source.items.length + ' 项技能，勾选时会读取说明。请先核实来源及内容。'
      skillSearch(content)
      confirm.hidden = false
      refresh()
      const items = source.items.sort(
        (a, b) => Number([b.name, b.path].includes(preferred)) - Number([a.name, a.path].includes(preferred)),
      )
      for (const item of items) {
        const check = el('input')
        check.type = 'checkbox'
        check.value = item.path
        check.setAttribute('aria-label', item.name)
        const name = el('strong', '', item.name)
        const caption = el('small', '', item.path)
        const key = { token: source.token, path: item.path }
        const file: ReadFile = (file) => request('file', { ...key, file })
        const actions = div('ww-skill-actions')
        const warnings = el('small', 'ww-skill-risk')
        const rights = div('')
        let preview: Promise<Skill> | undefined
        const read = async () => {
          preview ??= request<Skill>('preview', key).catch((error) => {
            preview = undefined
            throw error
          })
          const skill = await preview
          if (tick !== seq || !d.open) throw new DOMException('dismissed', 'AbortError')
          if (actions.childElementCount === 1) actions.prepend(reviewButton(skill, d, file))
          warnings.textContent = skill.warnings?.join(' · ') || ''
          rights.replaceChildren(skillRights(skill))
          if (!filename && item.path === 'SKILL.md') {
            name.textContent = item.name = skill.name
            check.setAttribute('aria-label', skill.name)
          }
          const exists = installed.some((s) => s.name === skill.name && s.version === skill.version)
          const other = installed.some((s) => s.name === skill.name)
          caption.textContent =
            (exists ? '已安装此版本 · ' : other ? '新版本 · ' : '') +
            skill.files.length +
            ' 个文件 · ' +
            item.path
          return skill
        }
        check.onchange = () =>
          run(async () => {
            check.disabled = true
            refresh()
            try {
              if (check.checked) selected.set(item.path, await read())
              else selected.delete(item.path)
            } catch (e) {
              check.checked = false
              throw e
            } finally {
              check.disabled = false
              refresh()
            }
          })
        actions.append(button('预览', undefined, async () => inspect(await read(), file), false, 'ww-confirm'))
        const row = div('ww-row', check, div('ww-grow', name, caption, rights, warnings), actions)
        content.append(row)
        if (item.path === preferred || (!filename && item.path === 'SKILL.md')) void read().catch(notify)
      }
    } catch (e) {
      if (tick === seq) state.textContent = (e as Error).message
    }
  }
  function refresh() {
    confirm.textContent = '安装所选 (' + selected.size + ')'
    confirm.disabled = installing || !selected.size || !!content.querySelector('input:checked:disabled')
  }
  async function install() {
    const source = batch
    if (installing || !source || !selected.size) return
    const items = [...selected.values()]
    if (new Set(items.map((i) => i.name)).size !== items.length) throw Error('请不要同时安装同名技能。')
    installing = true
    confirm.disabled = true
    for (const child of body.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input,button'))
      child.disabled = true
    const done: string[] = [], unchanged: string[] = []
    try {
      for (const s of items) {
        if (!d.open) break
        if (installed.some((i) => i.name === s.name && i.version === s.version)) {
          unchanged.push(s.name)
          continue
        }
        state.textContent = '正在安装 ' + s.name + '…' +
          (s.origin.startsWith('https://') ? ' 首次从 GitHub 下载可能需要几分钟。' : '')
        await source.request('install', {
          token: source.token,
          path: s.path,
          version: s.version,
        })
        done.push(s.name)
      }
      if (d.open) {
        await list()
        if (!state.textContent) state.textContent =
          (done.length ? '已安装 ' + done.join('、') + '。' : '') +
          (unchanged.length ? unchanged.join('、') + ' 已安装此版本。' : '')
      }
    } catch (e) {
      state.textContent = (done.length ? '已安装 ' + done.join('、') + '。' : '') + (e as Error).message
      for (const check of content.querySelectorAll<HTMLInputElement>('input:checked')) {
        const item = selected.get(check.value)
        if (item && done.includes(item.name)) {
          selected.delete(check.value)
          check.checked = false
        }
      }
      scroll.scrollTop = 0
    } finally {
      installing = false
      for (const child of body.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input,button'))
        child.disabled = false
      refresh()
    }
  }
  function uploadFiles(files: FileList) {
    if (!files.length || installing || drop.hidden || !d.open) return
    const file = files[0]
    if (files.length !== 1 || !/\.(zip|md)$/i.test(file.name) || file.size > 24 * 1024 * 1024) {
      change(local)
      state.textContent = '请一次上传一个 24 MB 以内的 Markdown 或 ZIP 文件。多个技能可打包成 ZIP。'
      return
    }
    run(() => load(form({ file }), '', file.name))
  }
  upload.onchange = () => {
    if (upload.files) uploadFiles(upload.files)
    upload.value = ''
  }
  d.ondragover = (event) => {
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    const allowed = !installing && !drop.hidden
    event.dataTransfer.dropEffect = allowed ? 'copy' : 'none'
    drop.classList.toggle('dragging', allowed)
  }
  d.ondragleave = (event) => {
    if (!d.contains(event.relatedTarget as Node)) drop.classList.remove('dragging')
  }
  d.ondrop = (event) => {
    event.preventDefault()
    drop.classList.remove('dragging')
    if (event.dataTransfer) uploadFiles(event.dataTransfer.files)
  }
  run(() => list(true))
}
