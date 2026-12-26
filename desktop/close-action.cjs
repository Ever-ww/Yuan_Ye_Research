const { readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

function closePreferences(profile) {
  const file = join(profile, 'close-action.json')
  let saved
  try { saved = JSON.parse(readFileSync(file, 'utf8')) } catch {}
  const valid = value => value === 'tray' || value === 'exit' ? value : 'ask'
  let action = valid(saved?.action)
  return {
    get: () => action,
    set(value) {
      const next = valid(value)
      writeFileSync(file, JSON.stringify({ action: next }) + '\n', 'utf8')
      action = next
    },
  }
}

function exitLabel(connected) {
  return connected ? '退出并停止后台' : '退出 YY'
}

function closePrompt(connected, explicit, status) {
  const warning = {
    BUSY: '后台仍有任务正在运行，退出可能中断任务。',
    LIVE: '插件仍有实时连接，退出将断开连接。',
    ERROR: '暂时无法确认后台是否空闲。',
  }[status]
  const detail = connected
    ? (warning || '') + '退出会停止当前工作台及其托管的后台，网页端也会断开。请先保存工作。收起到托盘可让任务继续运行。'
    : '收起后可点击托盘图标恢复窗口。'
  return {
    type: warning ? 'warning' : 'question', title: 'YY-Research',
    message: explicit ? '退出 YY 并停止后台？' : '关闭窗口时，如何处理 YY？',
    detail, buttons: [exitLabel(connected), '收起到托盘', '取消'],
    defaultId: 1, cancelId: 2, noLink: true,
    ...(!explicit && connected ? { checkboxLabel: '记住我的选择', checkboxChecked: false } : {}),
  }
}

module.exports = { closePreferences, exitLabel, closePrompt }
