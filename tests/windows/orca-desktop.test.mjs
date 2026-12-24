import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('已有 Orca 窗口和后台可以共存，只有确认切换才能请求退出指定的普通窗口', {
  skip: process.platform !== 'win32',
}, () => {
  const cases = JSON.parse(execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    fileURLToPath(new URL('./orca-desktop-fixture.ps1', import.meta.url)),
  ], { encoding: 'utf8', windowsHide: true }))

  for (const name of ['ok', 'child', 'serve', 'cimDenied', 'duplicate']) {
    const result = cases['detect-' + name]
    assert.equal(result.code, 0, name)
    assert.equal(result.response.running, true, name)
    assert.equal(result.signatures, 0, name)
    assert.equal(result.response.desktopInstance, undefined, name)
  }

  // Only an exactly pinned server is eligible for CLI pairing, even when
  // its window looks identical to a regular desktop.
  assert.equal(cases['pair-serve'].code, 0)
  assert.equal(cases['pair-serve'].response.instance, '7213-638921997000000000')
  assert.equal(cases['pair-serve'].signatures, 2)
  for (const name of ['ok', 'unpinned', 'wildcard']) assert.equal(cases['pair-' + name].code, 18, name)
  const instance = cases['pair-serve'].response.instance
  for (const name of ['ok', 'child', 'wildcard']) {
    assert.equal(cases['target-' + name].code, 0, name)
    assert.equal(cases['target-' + name].signatures, 2, name)
    assert.equal(cases['target-' + name].response, instance, name)
    assert.equal(cases['close-' + name].code, 0, name)
    assert.equal(cases['close-' + name].signatures, 2, name)
    assert.equal(cases['close-' + name].response, instance + '\r\nclosed', name)
    assert.equal(cases['close-' + name].waitMs, 15000, name)
  }
  for (const action of ['target', 'close']) {
    for (const name of ['noListener', 'serve', 'hidden']) assert.equal(cases[action + '-' + name].code, 18, name)
    assert.equal(cases[action + '-badCompanion'].code, 12)
  }
  // A failed Web probe allows an idle port only for a verified, visible
  // desktop. The switch is never accepted for pairing, launch or activation.
  for (const name of ['idle-pair', 'idle-start', 'idle-desktop']) assert.equal(cases[name].code, 18, name)
  for (const action of ['idle-target-', 'idle-close-']) {
    for (const name of ['ok', 'noListener']) {
      const result = cases[action + name]
      assert.equal(result.code, 0, action + name)
      assert.equal(result.signatures, 2, action + name)
      assert.equal(result.response, action === 'idle-target-' ? instance : instance + '\r\nclosed', action + name)
    }
    for (const name of ['occupied', 'multiPort', 'unconfirmed', 'unknownOwner', 'serve', 'hidden',
      'wrongUser', 'wrongSession', 'profile', 'duplicate', 'hiddenMain']) {
      assert.equal(cases[action + name].code, 18, action + name)
    }
    for (const name of ['untrusted', 'badCompanion']) assert.equal(cases[action + name].code, 12, action + name)
  }
  for (const name of ['idle-close-replacedAtClose', 'idle-close-cancelled']) assert.equal(cases[name].code, 16, name)
  assert.equal(cases['recheck-ok'].code, 0)
  assert.equal(cases['recheck-ok'].response, instance + '\r\nclosed')
  for (const name of ['recheck-occupied', 'recheck-multiPort', 'recheck-unconfirmed', 'recheck-unknownOwner', 'close-lostListener']) {
    assert.equal(cases[name].code, 18, name)
    assert.equal(cases[name].response, instance, name)
  }
  for (const name of ['noId', 'desktopReplaced', 'cancelled', 'windowHides']) {
    assert.equal(cases['close-' + name].code, 16, name)
  }
  const closeIssues = ['refused', 'closeThrows', 'timeout', 'newListener', 'newMain']
  for (const name of closeIssues) {
    assert.equal(cases['close-' + name].code, 19, name)
    assert.equal(cases['close-' + name].response, instance, name)
  }

  for (const action of ['target', 'desktop', 'close']) {
    for (const name of ['wrongPath', 'wrongUser', 'wrongSession', 'profile', 'unpinned', 'helper',
      'duplicate', 'hiddenMain', 'cimDenied', 'occupied', 'multiPort', 'exiting', 'free', 'unknownPath']) {
      assert.equal(cases[action + '-' + name].code, 18, action + '-' + name)
    }
    assert.equal(cases[action + '-untrusted'].code, 12)
  }
  for (const name of ['replaced', 'wrongId', 'desktopSwap']) assert.equal(cases['desktop-' + name].code, 16, name)
  assert.equal(cases['desktop-wildcard'].code, 18)
  for (const name of ['hidden', 'occupied', 'reopened', 'unconfirmed', 'profile', 'cimDenied', 'unknownPath']) {
    assert.equal(cases['start-' + name].code, 18, name)
  }
  for (const name of ['ok', 'serve', 'free']) assert.equal(cases['start-' + name].code, 0, name)
  for (const name of ['serve', 'windowOpens']) {
    assert.equal(cases['inspect-' + name].code, 16, name)
    assert.equal(cases['stop-' + name].code, 16, name)
    assert.equal(cases['release-' + name].code, 0, name)
  }
  const activations = ['ok', 'child', 'hidden', 'noListener', 'serve', 'promote'].map(name => 'desktop-' + name)
  const closes = ['ok', 'child', 'wildcard', ...closeIssues].map(name => 'close-' + name)
  closes.push('idle-close-ok', 'idle-close-noListener', 'recheck-ok')
  for (const [name, result] of Object.entries(cases)) {
    assert.equal(result.closes, Number(closes.includes(name)), name)
    assert.equal(result.kills, 0, name)
    const start = name === 'start-free'
    const activate = activations.includes(name)
    assert.equal(result.starts, Number(start || activate), name)
    if (activate) {
      assert.equal(result.signatures, 1, name)
      assert.equal(result.code, 0, name)
      assert.equal(result.flags, '', name)
    }
    if (start) assert.match(result.flags, /^--serve --serve-bind 127\.0\.0\.1 --serve-port 6768 /)
  }
})
