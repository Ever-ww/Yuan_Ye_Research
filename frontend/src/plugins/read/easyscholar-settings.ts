import { request } from './api'
import { ratingChanges, type RatingSettings } from './ratings'
import { metricPicker } from './metric-picker'

type Action = 'settings' | 'save' | 'test' | 'clear' | 'clear-cache' | 'sync'
const pending: Record<Action, string> = {
  settings: '正在读取配置…', save: '正在保存…', test: '正在查询 Nature…',
  clear: '正在清除配置…', 'clear-cache': '正在清除缓存…',
  sync: '正在通过 Nature 查询同步指标…',
}

export function configureEasyScholar(
  row: HTMLDetailsElement, links: HTMLElement, signal: AbortSignal,
  secretField: (row: HTMLDetailsElement, key: HTMLInputElement) => () => void,
) {
  const tag = row.querySelector<HTMLElement>('.rs-state')!
  tag.hidden = true
  const manage = document.createElement('button')
  manage.className = 'rs-manage-key'
  manage.type = 'button'
  manage.setAttribute('aria-controls', 'rs-credentials')
  manage.hidden = true
  const form = document.createElement('form')
  form.autocomplete = 'off'
  form.noValidate = true
  form.className = 'rs-scholar'
  form.setAttribute('aria-label', 'easyScholar 配置')
  form.innerHTML = `
    <div id="rs-credentials">
      <p>登录 easyScholar，在「开放接口」复制 SecretKey，粘贴到下方。</p>
      <div class="rs-field">
        <label for="rs-easyscholar-key">API Key</label>
        <div class="rs-line">
          <input id="rs-easyscholar-key" name="key" type="password" spellcheck="false"
                 aria-errormessage="rs-rating-result" placeholder="请输入 easyScholar 密钥">
        </div>
      </div>
      <fieldset disabled>
        <label class="rs-automatic">
          <input type="checkbox" name="automatic" aria-describedby="rs-rating-disclosure">
          自动查询期刊评级
        </label>
        <p class="rs-note" id="rs-rating-disclosure">导入或查看文献时自动查询。仅向 easyScholar 发送刊名或会议名，必要时向 Crossref 发送 DOI。不会上传 PDF。</p>
        <p class="rs-note">测试连接会查询期刊 Nature，不保存配置。</p>
        <div class="rs-actions">
          <button type="button" class="rs-clear" hidden>清除配置</button>
          <button type="button" hidden>清除缓存</button>
          <button type="button">测试连接</button>
        </div>
        <div class="rs-actions" hidden>
          <span></span>
          <button type="button">取消</button>
          <button type="button" class="rs-clear">确认清除</button>
        </div>
      </fieldset>
    </div>
    <p class="rs-result" id="rs-rating-result" role="status"></p>
    <button type="button" hidden>重新读取配置</button>
    <fieldset disabled>
      <div role="group" aria-label="文献列表标签" class="rs-metrics"></div>
      <div class="rs-actions rs-scholar-footer">
        <span class="rs-note">仅显示当前文献有数据的指标</span>
        <button type="button">取消</button>
        <button type="submit" class="rs-primary">保存</button>
      </div>
    </fieldset>`
  row.append(manage, form)
  const [body, preferences] = form.querySelectorAll('fieldset')
  const credentials = form.querySelector<HTMLElement>('#rs-credentials')!
  credentials.prepend(links)
  const [key, automatic] = form.querySelectorAll('input')
  const picker = metricPicker(form.querySelector<HTMLElement>('.rs-metrics')!)
  const discard = preferences.querySelector<HTMLButtonElement>('.rs-scholar-footer button')!
  const [actions, confirm] = body.querySelectorAll<HTMLElement>('.rs-actions')
  const [clear, clearCache, test] = actions.querySelectorAll('button')
  const [cancel, remove] = confirm.querySelectorAll('button')
  const retry = form.querySelector<HTMLButtonElement>(':scope > button')!
  const result = form.querySelector<HTMLElement>('.rs-result')!
  const hideKey = secretField(row, key)
  let settings: RatingSettings | undefined
  let busy = false

  function showKey(open: boolean) {
    credentials.hidden = !open
    manage.setAttribute('aria-expanded', String(open))
    manage.textContent = open ? '收起密钥' : '管理密钥'
    if (!open) hideKey()
  }

  function report(text: string, state: 'ok' | 'pending' | 'error' = 'ok') {
    result.dataset.state = state
    result.textContent = text
  }

  function update(data: RatingSettings, action: Action) {
    // Clearing cached ratings must not discard a pending selection from a manual sync.
    if (action === 'clear-cache' && settings) data = { ...data, metricOptions: settings.metricOptions }
    settings = data
    tag.hidden = false
    tag.classList.toggle('rs-ready', data.configured)
    tag.textContent = data.configured ? '已配置' : '未配置'
    manage.hidden = !data.configured
    clear.hidden = !data.configured
    clearCache.hidden = !data.cacheCount
    clearCache.textContent = '清除缓存（' + data.cacheCount + '）'
    key.required = !data.configured
    key.placeholder = data.configured ? '密钥已保存，留空保留' : '请输入 easyScholar 密钥'
    const preserve = action === 'clear-cache' || action === 'sync'
    if (!preserve) automatic.checked = data.automatic
    picker.sync.hidden = !data.configured
    picker.load(data, preserve)
    // The first read or a retry can finish after the user has pasted a key.
    if (action === 'save' || action === 'clear') {
      key.value = ''
      hideKey()
    }
    if (!preserve) showKey(!data.configured || !!key.value)
  }

  async function run(action: Action) {
    if (busy || signal.aborted || (action !== 'settings' && !settings)) return
    const withKey = action === 'test' || action === 'save'
    const secret = key.value.trim()
    if (action === 'sync' && secret) {
      showKey(true)
      report('请先保存新密钥，或清空输入后使用已保存的密钥同步。', 'error')
      key.focus()
      return
    }
    if (withKey && (secret ? !/^[!-~]{1,512}$/.test(secret) : !settings?.configured)) {
      key.setAttribute('aria-invalid', 'true')
      showKey(true)
      report(secret ? '密钥格式无效，请检查长度、空格和特殊字符。' : '请先填写 easyScholar 的 API Key。', 'error')
      key.focus()
      return
    }
    const displayOnly = action === 'save' && !secret && settings?.automatic === automatic.checked
    const payload = action === 'settings' ? undefined : {
      revision: settings!.revision,
      key: withKey && secret ? secret : undefined,
      automatic: action === 'save' ? automatic.checked : undefined,
      selectedMetrics: action === 'save' ? picker.values() : undefined,
    }
    const loading = action === 'settings'
    busy = body.disabled = preferences.disabled = manage.disabled = true
    key.disabled = !loading
    if (action === 'save') form.append(result)
    else if (action === 'sync') form.querySelector('.rs-discover')!.after(result)
    else credentials.after(result)
    retry.hidden = true
    report(pending[action], 'pending')
    const path = '/easyscholar/' + action
    try {
      if (action === 'test') {
        const response = await request<{ message: string }>(path, signal, payload)
        if (!signal.aborted) report(response.message)
        return
      }
      const readSignal = loading ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : signal
      const data = await request<RatingSettings>(path, readSignal, payload)
      if (signal.aborted) return
      if (!Array.isArray(data.metricOptions) || !Array.isArray(data.selectedMetrics)) {
        throw Error('当前 Read 后台缺少评级选项，请保存工作并从新版目录重启 YY。')
      }
      const before = settings?.metricOptions.length ?? 0
      update(data, action)
      if (action === 'sync') {
        const added = data.metricOptions.length - before
        report(added > 0 ? '同步完成，新增 ' + added + ' 项可选指标。' : '同步完成，暂未发现新指标。')
        return
      }
      if (action === 'settings') {
        report('')
        // A slow initial read may complete after the user has moved to another service.
        if (row.open && document.activeElement === row.querySelector('summary')) row.scrollIntoView({ block: 'start' })
      }
      else {
        ratingChanges.dispatchEvent(new CustomEvent('change', { detail: displayOnly ? 'display' : action }))
        report(action === 'save' ? '已保存，文献库可立即使用。'
          : action === 'clear' ? '已清除密钥和评级缓存。' : '已清除评级缓存。')
      }
    } catch (error) {
      if (signal.aborted) return
      report(loading && (error as Error).name === 'TimeoutError'
        ? '读取 Read 配置超时。已保留输入，请检查 Read 服务后重试。' : (error as Error).message, 'error')
      retry.hidden = action !== 'settings'
    } finally {
      busy = false
      key.disabled = false
      body.disabled = preferences.disabled = manage.disabled = !settings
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
    preferences.disabled = manage.disabled = true
    cancel.onclick = () => {
      actions.hidden = false
      confirm.hidden = true
      preferences.disabled = manage.disabled = false
      trigger.focus()
    }
    remove.onclick = () => { void run(action) }
    cancel.focus()
  }

  row.addEventListener('toggle', () => {
    if (row.open && !settings) void run('settings')
  }, { signal })
  manage.onclick = () => {
    showKey(credentials.hidden)
    if (!credentials.hidden) key.focus()
  }
  discard.onclick = () => {
    if (!settings) return
    key.value = ''
    hideKey()
    key.removeAttribute('aria-invalid')
    update(settings, 'settings')
    report('')
    row.open = false
    row.querySelector('summary')!.focus()
  }
  retry.onclick = () => { void run('settings') }
  test.onclick = () => { void run('test') }
  picker.sync.onclick = () => { void run('sync') }
  clear.onclick = () => confirmClear('clear')
  clearCache.onclick = () => confirmClear('clear-cache')
  form.oninput = () => {
    if (settings) report('')
    key.removeAttribute('aria-invalid')
  }
  form.onsubmit = event => {
    event.preventDefault()
    if (confirm.hidden) void run('save')
  }
}
