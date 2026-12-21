import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

// Refresh these together after reviewing the browser source maps and the
// upstream notices. See backend/src/note/documentation/THIRD_PARTY.md.
const lockHash = '0843d44c603021cc0878dafb493b4d3a08ba406b807c65ac0a7ebb5ccffb114f'
const noticesHash = '3345c4523055a435479243cdbba0e18c2d1fc1ac3db7302ea88acc2167274a2d'
const distributionHash = 'ae8e6cb89d5c10bb31c9ad19cab5ec31e41968bb2dde351bf8fba2601a943f5f'
const notices = 'THIRD_PARTY_BUNDLED.txt'

function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

function verifyText(path, expected) {
  // The Windows checkout may have CRLF line endings.
  if (digest(readFileSync(path, 'utf8').replaceAll('\r\n', '\n')) !== expected)
    throw Error('Note 依赖或许可发生变化，请重新核对上游声明：' + path)
}

export function verifyNoteLicenseSource(root) {
  verifyText(join(root, 'backend/src/note/scripts/vendor_lock.json'), lockHash)
  const source = join(root, 'resources/licenses/note', notices)
  verifyText(source, noticesHash)
  return source
}

// Hash the shipped files, including every selected Mermaid chunk. A matching
// tarball in the setup lock alone would not catch an extra or replaced chunk.
// Font bytes are checked separately in font-audit.mjs.
export function verifyNoteLicenses(app) {
  const note = join(app, 'runtime/yy-note')
  verifyText(join(note, notices), noticesHash)
  const index = readFileSync(join(note, 'LICENSES.md'), 'utf8')
  for (const marker of ['2025 Gamosoft', '2026 Steph Ango', 'Permission is hereby granted',
    'THIRD_PARTY_NOTICES.md', notices]) {
    if (!index.includes(marker)) throw Error('Note 许可索引缺失：' + marker)
  }
  const vendor = join(note, '_internal/frontend/vendor')
  const files = readdirSync(vendor, { recursive: true, withFileTypes: true })
    .filter(file => file.isFile())
    .map(file => relative(vendor, join(file.parentPath, file.name)).replaceAll('\\', '/'))
    .filter(name => /(?:\/LICENSE|\.(?:m?js|css)|^THIRD_PARTY_NOTICES\.md)$/i.test(name))
    .sort()
  const hash = createHash('sha256')
  for (const name of files) hash.update(name + '\0' + digest(readFileSync(join(vendor, name))) + '\n')
  if (hash.digest('hex') !== distributionHash) throw Error('Note 浏览器组件与已核对的许可清单不匹配。')
}
