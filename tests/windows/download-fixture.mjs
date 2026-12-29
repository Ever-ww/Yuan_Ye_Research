import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Only the staged test helper can contact the loopback HTTP fixture. In the
// product neither the endpoint nor the transport policy is user-configurable.
export function stageDownload(root, port) {
  const dir = join(root, 'backend/src/orca')
  mkdirSync(dir, { recursive: true })
  const script = readFileSync(new URL('../../download-orca.cmd', import.meta.url), 'utf8')
  const url = 'https://github.com/stablyai/orca/releases/latest/download/'
  assert.ok(script.includes(url))
  writeFileSync(join(root, 'download-orca.cmd'), script.replace(url, 'http://127.0.0.1:' + port + '/'))
  const helper = readFileSync(new URL('../../backend/src/orca/download.ps1', import.meta.url), 'utf8')
  const policy = "$url.Scheme -ne 'https' -or !$url.IsDefaultPort"
  assert.ok(helper.includes(policy))
  writeFileSync(join(dir, 'download.ps1'), helper.replace(policy, "$url.Scheme -ne 'http' -or $url.Port -ne " + port)
    .replace("'github.com'", "'127.0.0.1'"))
}
