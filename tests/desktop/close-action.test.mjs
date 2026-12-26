import assert from 'node:assert/strict'
import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { closePreferences, closePrompt } from '../../desktop/close-action.cjs'

test('桌面和 Web 先启动共用关闭方式，旧偏好和无效配置退回询问', () => {
  using profile = mkdtempDisposableSync(join(tmpdir(), 'yy-close-'))
  const open = () => closePreferences(profile.path)
  assert.equal(open().get(), 'ask')
  for (const action of ['exit','tray','ask']) {
    open().set(action)
    assert.equal(open().get(), action)
  }
  for (const data of ['{', 'null', '{"action":"invalid"}', '{"shared":"exit","owned":"tray"}']) {
    writeFileSync(join(profile.path, 'close-action.json'), data)
    assert.equal(open().get(), 'ask')
  }
})

test('后台忙碌、实时连接和未知状态均建议保留任务，显式退出不覆盖关窗偏好', () => {
  for (const [status, detail] of [['BUSY', /任务正在运行/], ['LIVE', /实时连接/], ['ERROR', /无法确认/]]) {
    const prompt = closePrompt(true, false, status)
    assert.equal(prompt.type, 'warning')
    assert.match(prompt.detail, detail)
    assert.equal(prompt.buttons[prompt.defaultId], '收起到托盘')
  }
  assert.equal(closePrompt(true, true).checkboxLabel, undefined)
  assert.match(closePrompt(true, false).detail, /网页端也会断开/)
  assert.equal(closePrompt(true, false).buttons[0], '退出并停止后台')
})
