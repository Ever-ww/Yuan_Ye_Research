import type { OrcaStatus } from './service'

function bytes(count: number) {
  const units = ['B', 'KB', 'MB', 'GB']
  let value = count, unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return value.toFixed(unit > 0 ? 1 : 0) + ' ' + units[unit]
}

export function downloadMeter() {
  const root = document.createElement('div')
  root.className = 'orca-transfer'
  root.hidden = true
  root.innerHTML = `
    <span role="status"></span>
    <span class="orca-transfer-size"></span>
    <strong></strong>
    <progress aria-label="Orca 安装包下载进度" max="100"></progress>`
  const [label, amount] = root.querySelectorAll('span')
  const percentage = root.querySelector('strong')!
  const bar = root.querySelector('progress')!
  const phases = {
    preparing: '正在获取安装包信息',
    downloading: '正在下载安装包',
    retrying: '正在重新连接',
    verifying: '正在校验安装包签名',
  }
  function update(state?: OrcaStatus['downloadProgress']) {
    root.hidden = false
    const phase = state?.phase ?? 'preparing'
    const received = Math.max(0, state?.received || 0)
    // During a transfer only the server can tell us its size. Once the
    // transfer finishes, the file length is known even for chunked downloads.
    const total = state?.total ?? (phase === 'verifying' ? received : null)
    let text = ''
    let percent = ''
    if (total && total >= received) {
      bar.value = 100 * received / total
      percent = Math.floor(bar.value) + '%'
      text = bytes(received) + ' / ' + bytes(total)
    } else {
      bar.removeAttribute('value')
      if (received > 0) text = '已下载 ' + bytes(received) + ' · 总大小未知'
    }
    if (label.textContent !== phases[phase]) label.textContent = phases[phase]
    if (amount.textContent !== text) amount.textContent = text
    if (percentage.textContent !== percent) percentage.textContent = percent
    bar.setAttribute('aria-valuetext', [phases[phase], percent, text].filter(Boolean).join('，'))
  }
  return { root, update }
}
