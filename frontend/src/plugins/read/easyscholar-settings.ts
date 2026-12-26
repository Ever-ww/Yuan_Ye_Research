import { request } from './api'
import { listMetrics, ratingChanges, type RatingSettings } from './ratings'

type Action = 'settings' | 'save' | 'test' | 'clear' | 'clear-cache'
const pending: Record<Action, string> = {
  settings: '正在读取配置…', save: '正在保存…', test: '正在查询 Nature…',
  clear: '正在清除配置…', 'clear-cache': '正在清除缓存…',
}

export function configureEasyScholar(
  row: HTMLDetailsElement, links: HTMLElement, signal: AbortSignal,
  secretField: (row: HTMLDetailsElement, key: HTMLInputElement) => () => void,
) {
  const tag = row.querySelector<HTMLElement>('.rs-state')!
  tag.hidden = true
  const form = document.createElement('form')
  form.autocomplete = 'off'
  form.noValidate = true
  form.setAttribute('aria-label', 'easyScholar 配置')
  form.innerHTML = `
    <fieldset disabled>
      <p>登录 easyScholar，在「开放接口」复制 SecretKey，粘贴到下方。</p>
      <div class="rs-field">
        <label for="rs-easyscholar-key">API Key</label>
        <div class="rs-line">
          <input id="rs-easyscholar-key" name="key" type="password" spellcheck="false"
                 aria-errormessage="rs-rating-result" placeholder="请输入 easyScholar 密钥">
        </div>
      </div>
      <label class="rs-automatic">
        <input type="checkbox" name="automatic" aria-describedby="rs-rating-disclosure">
        自动查询期刊评级
      </label>
      <p class="rs-note" id="rs-rating-disclosure">开启后，导入论文或查看文献详情时自动查询。需要识别刊名时会将 DOI 发给 Crossref，查询评级时会将刊名或会议名发给 easyScholar。不会上传 PDF。</p>
      <div role="group" aria-label="文献列表标签">
        文献列表标签
        <div class="rs-list-metrics"></div>
        <p class="rs-note">列表优先展示前三个可用标签，文献详情保留完整结果。</p>
      </div>
      <p class="rs-note">测试连接会查询期刊 Nature，不保存配置。</p>
      <div class="rs-actions">
        <button type="button" class="rs-clear" hidden>清除配置</button>
        <button type="button" hidden>清除缓存</button>
        <button type="button">测试连接</button>
        <button type="submit" class="rs-primary">保存</button>
      </div>
      <div class="rs-actions" hidden>
        <span></span>
        <button type="button">取消</button>
        <button type="button" class="rs-clear">确认清除</button>
      </div>
    </fieldset>
    <p class="rs-result" id="rs-rating-result" role="status"></p>
    <button type="button" hidden>重新读取配置</button>`
  row.append(form)
  const body = form.querySelector('fieldset')!
  body.prepend(links)
  const [key, automatic] = body.querySelectorAll('input')
  const metricInputs = Array.from(listMetrics, ([value, text]) => {
    const label = document.createElement('label')
    label.className = 'rs-automatic'
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.value = value
    label.append(checkbox, text)
    form.querySelector('.rs-list-metrics')!.append(label)
    return checkbox
  })
  const [actions, confirm] = body.querySelectorAll<HTMLElement>('.rs-actions')
  const [clear, clearCache, test] = actions.querySelectorAll('button')
  const [cancel, remove] = confirm.querySelectorAll('button')
  const retry = form.querySelector<HTMLButtonElement>(':scope > button')!
  const result = form.querySelector<HTMLElement>('.rs-result')!
  const hideKey = secretField(row, key)
  let settings: RatingSettings | undefined
  let busy = false

  function report(text: string, state: 'ok' | 'pending' | 'error' = 'ok') {
    result.dataset.state = state
    result.textContent = text
  }

  function update(data: RatingSettings, keepEdits: boolean) {
    settings = data
    tag.hidden = false
    tag.classList.toggle('rs-ready', data.configured)
    tag.textContent = data.configured ? (data.automatic ? '自动查询' : '已配置') : '未配置'
    clear.hidden = !data.configured
    clearCache.hidden = !data.cacheCount
    clearCache.textContent = '清除缓存（' + data.cacheCount + '）'
    key.required = !data.configured
    key.placeholder = data.configured ? '密钥已保存，留空保留' : '请输入 easyScholar 密钥'
    if (!keepEdits) {
      automatic.checked = data.automatic
      for (const input of metricInputs) input.checked = !data.hiddenMetrics?.includes(input.value)
      key.value = ''
      hideKey()
    }
  }

  async function run(action: Action) {
    if (busy || signal.aborted || (action !== 'settings' && !settings)) return
    const withKey = action === 'test' || action === 'save'
    const secret = key.value.trim()
    if (withKey && (secret ? !/^[!-~]{1,512}$/.test(secret) : !settings?.configured)) {
      key.setAttribute('aria-invalid', 'true')
      report(secret ? '密钥格式无效，请检查长度、空格和特殊字符。' : '请先填写 easyScholar 的 API Key。', 'error')
      key.focus()
      return
    }
    const payload = action === 'settings' ? undefined : {
      revision: settings!.revision,
      key: withKey && secret ? secret : undefined,
      automatic: action === 'save' ? automatic.checked : undefined,
      hiddenMetrics: action === 'save' ? metricInputs.filter(input => !input.checked).map(input => input.value) : undefined,
    }
    busy = body.disabled = true
    retry.hidden = true
    report(pending[action], 'pending')
    const path = '/easyscholar/' + action
    try {
      if (action === 'test') {
        const response = await request<{ message: string }>(path, signal, payload)
        if (!signal.aborted) report(response.message)
        return
      }
      const data = await request<RatingSettings>(path, signal, payload)
      if (signal.aborted) return
      update(data, action === 'clear-cache')
      if (action === 'settings') report('')
      else {
        ratingChanges.dispatchEvent(new CustomEvent('change', { detail: action }))
        report(action === 'save' ? '已保存，文献库可立即使用。'
          : action === 'clear' ? '已清除密钥和评级缓存。' : '已清除评级缓存。')
      }
    } catch (error) {
      if (signal.aborted) return
      report((error as Error).message, 'error')
      retry.hidden = action !== 'settings'
    } finally {
      busy = false
      body.disabled = !settings
      actions.hidden = false
      confirm.hidden = true
    }
  }

  function confirmClear(action: 'clear' | 'clear-cache') {
    const trigger = action === 'clear' ? clear : clearCache
    confirm.querySelector('span')!.textContent = action === 'clear'
      ? '清除本机密钥和评级缓存，同时关闭自动查询？'
      : '清除本机评级缓存？密钥和查询设置将保留。'
    actions.hidden = true
    confirm.hidden = false
    cancel.onclick = () => {
      actions.hidden = false
      confirm.hidden = true
      trigger.focus()
    }
    remove.onclick = () => { void run(action) }
    cancel.focus()
  }

  row.addEventListener('toggle', () => {
    if (row.open && !settings) void run('settings')
  }, { signal })
  retry.onclick = () => { void run('settings') }
  test.onclick = () => { void run('test') }
  clear.onclick = () => confirmClear('clear')
  clearCache.onclick = () => confirmClear('clear-cache')
  form.oninput = () => {
    report('')
    key.removeAttribute('aria-invalid')
  }
  form.onsubmit = event => {
    event.preventDefault()
    if (confirm.hidden) void run('save')
  }
}
