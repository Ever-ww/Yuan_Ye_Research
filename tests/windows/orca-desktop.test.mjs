import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('已有 Orca 窗口和后台可以共存，不争用端口、不重复启动、不关闭已打开的窗口', {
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
  for (const name of ['ok', 'child', 'hidden', 'wildcard']) {
    assert.equal(cases['target-' + name].code, 0, name)
    assert.equal(cases['target-' + name].response, null, name)
  }
  for (const name of ['noListener', 'serve']) assert.equal(cases['target-' + name].code, 18, name)

  for (const action of ['target', 'desktop']) {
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
  for (const [name, result] of Object.entries(cases)) {
    assert.equal(result.closes, 0, name)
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
