import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { verifyPackageFrontendLicenses } from './frontend-licenses.mjs'
import { verifyNoteLicenses } from './note-licenses.mjs'
import { verifyRuntimeLicenses } from './runtime-licenses.mjs'

const project = join(import.meta.dirname, '..')

export function verifyPublicCatalog(directory) {
  const data = readFileSync(join(directory, 'catalog.json.gz'))
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'))
  if (data.length !== manifest.bytes || createHash('sha256').update(data).digest('hex') !== manifest.sha256)
    throw Error('公共技能目录与清单不一致')
  const catalog = JSON.parse(gunzipSync(data, {maxOutputLength: 96 * 1024 * 1024}))
  let count = 0, described = 0
  for (const entry of catalog.repos) {
    count += entry.skills.length
    const descriptions = entry.skills.filter(s => s.description?.trim()).length
    described += descriptions
    const license = (entry.license || '').trim().toUpperCase().replace(/[ _]+/g, '-')
    const restricted = ['', 'NOASSERTION', 'OTHER', 'NONE'].includes(license) ||
      (entry.licenseStatus && entry.licenseStatus !== 'identified') ||
      /-NC-|-ND-|^BUSL-|^POLYFORM-NONCOMMERCIAL/.test(license)
    if (restricted && (entry.description || descriptions)) throw Error('许可不明或受限的仓库不应附带简介：' + entry.repo)
  }
  if (!count || count !== manifest.count || described !== manifest.described ||
      catalog.repos.length !== manifest.packages || catalog.generatedAt !== manifest.generatedAt)
    throw Error('公共技能目录统计不一致')
}

export function verifyPackageLicenses(root) {
  for (const name of ['COPYRIGHT.md', 'THIRD_PARTY.md']) {
    if (!readFileSync(join(root, name)).equals(readFileSync(join(project, name))))
      throw Error('版权或许可索引不一致：' + name)
  }
  verifyPackageFrontendLicenses(root)
  verifyNoteLicenses(join(root, 'app'))
  verifyRuntimeLicenses(root)
  verifyPublicCatalog(join(root, 'app/runtime/yy-read/_internal/skills/bundled'))
}
