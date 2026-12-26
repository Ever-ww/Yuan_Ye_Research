import assert from 'node:assert/strict'
import test from 'node:test'
import { policy } from '../../desktop/navigation.cjs'
import { workspaceOrigin } from '../../desktop/workspace.cjs'

const yy = workspaceOrigin('5173')
const rules = policy(yy)
const orca = 'http://127.0.0.1:6768/web-index.html'
const note = 'http://127.0.0.1:6772/'

test('桌面根页面限制在指定的回环端口', () => {
  assert.equal(yy, 'http://127.0.0.1:5173')
  for (const port of ['0', '99999', 'https://example.org', '5173@invalid.example', '5173/test', ' 5173']) {
    assert.throws(() => workspaceOrigin(port))
  }
  for (const page of [yy, yy + '/?plugin=read', yy + '/index.html#write']) assert.ok(rules.mainPage(page))
  for (const page of [orca, note, yy + '/api/yy/uninstall', 'https://example.org', 'file:///tmp', 'about:blank',
    'http://127.0.0.1:5173@invalid.example/', 'http://user@127.0.0.1:5173/']) assert.ok(!rules.mainPage(page))
})

test('外链仅转交常规 HTTPS 和固定本机入口，配对数据不转交系统浏览器', () => {
  for (const page of [orca, note, yy + '/', 'https://github.com/Ever-ww/Yuan_Ye_Research#readme']) {
    assert.equal(rules.external(page), page)
  }
  for (const page of ['http://example.org', 'file:///C:/Windows', 'javascript:alert(1)', 'data:text/plain,hello',
    'https://name:pass@example.org', 'orca://pair?code=unused', 'https://example.org/#pairing=unused',
    orca + '#pairing=unused', note + '?q=test', yy + '/api/yy/health', 'http://127.0.0.1:6911']) {
    assert.equal(rules.external(page), undefined)
  }
})

test('只为工作台和内嵌服务开放所需权限，剪贴板读取和 Orca 麦克风均需单次询问', () => {
  for (const page of [yy, orca, note]) {
    assert.equal(rules.permission(page, 'clipboard-sanitized-write'), true)
    assert.equal(rules.permission(page, 'clipboard-read'), '读取剪贴板')
    assert.equal(rules.permission(page, 'media', ['video']), false)
    assert.equal(rules.permission(page, 'openExternal'), false)
  }
  assert.equal(rules.permission(orca, 'media', ['audio']), '使用麦克风')
  assert.equal(rules.permission(orca, 'media', ['audio', 'video']), false)
  assert.equal(rules.permission(yy, 'media', ['audio']), false)
  for (const permission of ['clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'loopback-network', 'media']) {
    assert.equal(rules.permission('https://example.org', permission, ['audio']), false)
  }
})
