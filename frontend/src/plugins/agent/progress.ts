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

// Only a reported file length can establish a percentage. Verifying the
// completed file is a separate phase and can still reject the installer.
export function downloadMeter() {
  const root = document.createElement('div')
  root.className = 'orca-transfer'
  root.hidden = true
  root.innerHTML = `
    <div><span role="status"></span><span></span></div>
    <progress aria-label="Orca 安装包下载进度" max="100"></progress>`
  const [label, amount] = root.querySelectorAll('span')
  const bar = root.querySelector('progress')!
  const phases = {
    preparing: '正在获取安装包信息',
    downloading: '正在下载安装包',
    retrying: '正在切换下载方式',
    verifying: '正在校验安装包签名',
  }
  function update(state?: OrcaStatus['downloadProgress']) {
    root.hidden = false
    const phase = state?.phase ?? 'preparing'
    const received = Math.max(0, state?.received || 0)
    const total = state?.total
    let text = received > 0 ? '已下载 ' + bytes(received) : ''
    if (phase === 'downloading' && total && total >= received) {
      const percent = Math.floor(100 * received / total)
      bar.value = percent
      text = bytes(received) + ' / ' + bytes(total) + ' · ' + percent + '%'
    } else {
      bar.removeAttribute('value')
    }
    if (label.textContent !== phases[phase]) label.textContent = phases[phase]
    if (amount.textContent !== text) amount.textContent = text
    bar.setAttribute('aria-valuetext', [phases[phase], text].filter(Boolean).join('，'))
  }
  return { root, update }
}
