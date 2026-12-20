import { createElement, Paperclip, SquareSlash, X, type IconNode } from 'lucide'
import './agent-composer.css'

export type ChatImage = { name: string; mimeType: string; data: string }
export type ChatCommand = { name: string; description: string }
type Options = {
  signal: AbortSignal
  localCommands?: () => ChatCommand[]
  commands: () => Promise<ChatCommand[]>
  change: () => void
  error: (text: string) => void
}

const maxCount = 4
const maxBytes = 4 * 1024 * 1024
const formats = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

function div(name: string) {
  const node = document.createElement('div')
  node.className = 'yy-chat-' + name
  return node
}

function button(label: string, glyph?: IconNode, size = 16) {
  const node = document.createElement('button')
  node.type = 'button'
  node.title = label
  node.setAttribute('aria-label', label)
  if (glyph) node.append(createElement(glyph, { width: size, height: size, 'stroke-width': 1.8, 'aria-hidden': 'true' }))
  return node
}

// The clipboard and file pickers can both supply missing or inaccurate MIME types.
async function readImage(file: File): Promise<ChatImage> {
  const signature = String.fromCharCode(...new Uint8Array(await file.slice(0, 12).arrayBuffer()))
  const mimeType = signature.startsWith('\x89PNG\r\n\x1a\n') ? 'image/png'
    : signature.startsWith('\xff\xd8\xff') ? 'image/jpeg'
    : /^GIF8[79]a/.test(signature) ? 'image/gif'
    : signature.startsWith('RIFF') && signature.endsWith('WEBP') ? 'image/webp' : undefined
  if (!mimeType) throw Error('仅支持 PNG、JPEG、WebP 和 GIF 图片。')
  const preview = new Image()
  preview.src = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(Error('无法读取图片，请重新选择。'))
    reader.readAsDataURL(file.slice(0, file.size, mimeType))
  })
  await preview.decode().catch(() => { throw Error('图片无法打开，请检查文件是否完整。') })
  const cleaned = file.name.trim().replace(/[\\/\0-\x1f\x7f<>:"|?*\u202a-\u202e\u2066-\u2069]/g, '_')
  const name = cleaned.replaceAll('.', '') ? Array.from(cleaned).slice(0, 128).join('') : '图片.' + mimeType.slice(6)
  return { name, mimeType, data: preview.src.split(',')[1] }
}

function zoom(holder: HTMLElement, image: HTMLImageElement) {
  const dialog = document.createElement('dialog')
  dialog.className = 'yy-chat-zoom'
  dialog.setAttribute('aria-label', '图片预览')
  const close = button('关闭图片预览', X, 18)
  const label = document.createElement('span')
  label.textContent = label.title = image.alt
  dialog.append(image.cloneNode(), label, close)
  dialog.onclick = event => { if (event.target === dialog) dialog.close() }
  close.onclick = () => dialog.close()
  dialog.onclose = () => dialog.remove()
  holder.append(dialog)
  dialog.showModal()
}

export function imageStrip(images: ChatImage[]) {
  const strip = div('images')
  for (const { name, mimeType, data } of images) {
    if (!formats.includes(mimeType)) continue
    const holder = div('image')
    const open = button('预览图片 ' + name)
    const image = new Image()
    image.alt = name
    image.src = 'data:' + mimeType + ';base64,' + data
    open.append(image)
    open.onclick = () => zoom(holder, image)
    holder.append(open)
    strip.append(holder)
  }
  return strip
}

// Keep focus and IME composition in the textarea. Only fill in the command here;
// dispatch and argument handling belong to the active conversation.
function slashMenu(input: HTMLTextAreaElement, trigger: HTMLButtonElement, { localCommands, commands, signal, error }: Options) {
  const menu = div('commands')
  menu.id = 'yy-commands-' + crypto.randomUUID()
  menu.setAttribute('role', 'listbox')
  menu.setAttribute('aria-label', '斜杠命令')
  menu.onmousedown = event => event.preventDefault()
  trigger.setAttribute('aria-haspopup', 'listbox')
  trigger.setAttribute('aria-expanded', 'false')
  let request = 0, selected = 0, query = '', failure = ''
  let actions: ChatCommand[] = [], loading = false
  let rows: HTMLElement[] = []
  const resize = new ResizeObserver(position)

  function close() {
    if (!menu.isConnected) return
    request++
    resize.disconnect()
    menu.remove()
    trigger.setAttribute('aria-expanded', 'false')
    input.removeAttribute('aria-controls')
    input.removeAttribute('aria-activedescendant')
  }

  function highlight(index: number) {
    rows[selected]?.setAttribute('aria-selected', 'false')
    selected = index
    const row = rows[index]
    row.setAttribute('aria-selected', 'true')
    input.setAttribute('aria-activedescendant', row.id)
    row.scrollIntoView({ block: 'nearest' })
  }

  function render(keepSelection = false) {
    const active = keepSelection ? rows[selected]?.dataset.command : undefined
    const items = actions.filter(({ name, description }) =>
      name.toLowerCase().includes(query) || description.toLowerCase().includes(query))
    menu.replaceChildren()
    input.removeAttribute('aria-activedescendant')
    rows = items.map(({ name, description }, index) => {
      const row = div('command')
      row.id = menu.id + '-' + index
      row.dataset.command = name
      row.setAttribute('role', 'option')
      const label = document.createElement('strong'), detail = document.createElement('span')
      label.textContent = '/' + name
      detail.textContent = description
      row.title = description || label.textContent
      row.append(label, detail)
      row.onpointermove = () => { if (index !== selected) highlight(index) }
      row.onclick = () => {
        close()
        const prefix = '/' + name + ' '
        // A draft can start with an absolute path. Only replace a slash query
        // or a known command. Leave all other text untouched.
        const previous = /^\/([^\s/]+)\s+/.exec(input.value)
        const text = match() ? '' : previous && actions.some(item => item.name === previous[1])
          ? input.value.slice(previous[0].length) : input.value
        if (input.maxLength >= 0 && text.length + prefix.length > input.maxLength)
          return error('输入内容过长，请缩短后再添加命令。')
        input.value = prefix + text
        input.focus({ preventScroll: true })
        input.setSelectionRange(input.value.length, input.value.length)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
      menu.append(row)
      return row
    })
    if (rows.length) {
      const index = items.findIndex(item => item.name === active)
      highlight(index < 0 ? Math.max(0, items.findIndex(item => item.name.toLowerCase() === query)) : index)
    }
    if (!rows.length || failure) {
      const status = div('command-hint')
      status.setAttribute('role', 'status')
      status.textContent = failure || (loading ? '正在获取命令…' : query ? '没有匹配的命令' : '当前对话暂无可用命令')
      menu.append(status)
    }
  }

  function position() {
    if (!menu.isConnected) return
    const rect = (input.parentElement || input).getBoundingClientRect()
    if (!rect.width || !rect.height) return close()
    const width = Math.min(innerWidth - 16, Math.max(268, Math.min(rect.width, 440)))
    const above = rect.top > innerHeight - rect.bottom
    menu.style.width = width + 'px'
    menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - width - 8)) + 'px'
    menu.style.bottom = above ? innerHeight - rect.top + 6 + 'px' : ''
    menu.style.top = above ? '' : rect.bottom + 6 + 'px'
    menu.style.maxHeight = Math.min(300, (above ? rect.top : innerHeight - rect.bottom) - 14) + 'px'
  }

  async function show(filter: string) {
    if (trigger.disabled || input.disabled || signal.aborted) return
    query = filter.toLowerCase()
    if (menu.isConnected) return render()
    const token = ++request
    document.body.append(menu)
    resize.observe(input.parentElement || input)
    position()
    trigger.setAttribute('aria-expanded', 'true')
    input.setAttribute('aria-controls', menu.id)
    // Local commands remain available even if the native session cannot be reached.
    const seen = new Set<string>()
    const unique = ({ name }: ChatCommand) => {
      const key = name.toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    }
    actions = localCommands?.().filter(unique) ?? []
    loading = true
    failure = ''
    render()
    try {
      const result = await commands()
      if (request !== token) return
      actions.push(...result.filter(unique))
    } catch (error) {
      if (request !== token) return
      failure = error instanceof Error ? error.message : '获取命令失败，请重试。'
    }
    loading = false
    render(true)
  }

  const match = () => /^\/([^\s/]*)$/.exec(input.value)
  trigger.onmousedown = event => event.preventDefault()
  trigger.onclick = () => {
    if (menu.isConnected) return close()
    input.focus({ preventScroll: true })
    void show(match()?.[1] ?? '')
  }
  input.addEventListener('input', () => {
    const found = match()
    if (found) void show(found[1])
    else close()
  }, { signal })
  input.addEventListener('keydown', event => {
    if (!menu.isConnected || event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') close()
    else if (rows.length && ['ArrowUp', 'ArrowDown'].includes(event.key))
      highlight((selected + (event.key === 'ArrowUp' ? -1 : 1) + rows.length) % rows.length)
    else if (rows.length && !event.shiftKey && (event.key === 'Enter' || event.key === 'Tab')) rows[selected].click()
    // Do not submit a partial command while the list is loading.
    else if (event.key !== 'Enter' || event.shiftKey || (input.value !== '/' && !loading)) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }, { capture: true, signal })
  input.addEventListener('blur', close, { signal })
  window.addEventListener('resize', position, { signal })
  window.addEventListener('blur', close, { signal })
  signal.addEventListener('abort', close, { once: true })
  return close
}

export function agentComposer(input: HTMLTextAreaElement, options: Options) {
  const { signal, change, error } = options
  const tools = div('tools'), tray = div('tray')
  tray.hidden = true
  tray.setAttribute('aria-live', 'polite')
  const attach = button('添加图片', Paperclip)
  const slash = button('斜杠命令', SquareSlash)
  const picker = document.createElement('input')
  picker.type = 'file'
  picker.accept = formats.join(',')
  picker.multiple = picker.hidden = true
  attach.title = '添加图片，也可粘贴或拖入（最多 4 张，共 4 MiB）'
  tools.append(attach, slash, picker)
  const closeMenu = slashMenu(input, slash, options)
  let images: ChatImage[] = []
  let locked = false, busy = false, batch = 0
  function update() {
    attach.disabled = locked || busy || images.length >= maxCount
    slash.disabled = locked
    tray.querySelectorAll<HTMLButtonElement>('.yy-chat-remove').forEach(node => node.disabled = locked || busy)
    tray.setAttribute('aria-busy', String(busy))
  }
  function setImages(values: ChatImage[] = []) {
    batch++
    busy = false
    closeMenu()
    images = values.slice()
    const strip = imageStrip(images)
    Array.from(strip.children).forEach((holder, index) => {
      const remove = button('移除图片 ' + images[index].name, X, 12)
      remove.className = 'yy-chat-remove'
      remove.onclick = () => {
        setImages(images.filter((_, i) => i !== index))
        change()
        input.focus({ preventScroll: true })
      }
      holder.append(remove)
    })
    tray.replaceChildren(strip)
    tray.hidden = !images.length
    update()
  }
  async function add(files: File[]) {
    if (!files.length || locked || signal.aborted || input.disabled) return
    if (busy) return error('正在读取图片，请稍后再试。')
    if (files.length + images.length > maxCount) return error('一条消息最多添加 4 张图片。')
    const bytes = images.reduce((sum, image) => sum + image.data.length * .75 -
      (image.data.endsWith('==') ? 2 : image.data.endsWith('=') ? 1 : 0), 0)
    if (files.reduce((sum, file) => sum + file.size, bytes) > maxBytes) return error('图片总大小不能超过 4 MiB。')
    const token = ++batch
    busy = true
    update()
    change()
    try {
      const added = await Promise.all(files.map(readImage))
      if (signal.aborted || batch !== token) return
      setImages([...images, ...added])
    } catch (reason) {
      if (signal.aborted || batch !== token) return
      busy = false
      update()
      error(reason instanceof Error ? reason.message : '无法读取图片，请重新选择。')
    }
    change()
  }
  attach.onclick = () => picker.click()
  picker.onchange = () => {
    void add(Array.from(picker.files || []))
    picker.value = ''
    input.focus({ preventScroll: true })
  }
  input.addEventListener('paste', event => {
    const files = event.clipboardData?.files
    if (!files?.length) return
    event.preventDefault()
    void add(Array.from(files))
  }, { signal })
  // Both clients assemble the surrounding composer after creating these tools.
  queueMicrotask(() => {
    const root = input.parentElement ?? input
    root.addEventListener('dragover', event => {
      if (!event.dataTransfer?.types.includes('Files')) return
      event.preventDefault()
      event.stopPropagation()
      root.classList.toggle('yy-chat-dropping', !locked)
    }, { signal })
    root.addEventListener('dragleave', () => root.classList.remove('yy-chat-dropping'), { signal })
    root.addEventListener('drop', event => {
      root.classList.remove('yy-chat-dropping')
      if (!event.dataTransfer?.files.length) return
      event.preventDefault()
      event.stopPropagation()
      void add(Array.from(event.dataTransfer.files))
    }, { signal })
  })
  return {
    tools, tray, images: () => images.slice(), setImages, busy: () => busy,
    lock(value: boolean) {
      if (value) closeMenu()
      locked = value
      update()
    },
  }
}
