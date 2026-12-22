import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// A record of what YY observed, never permission to uninstall an application.
// A download only belongs to YY if this instance completed the transfer AND
// the Windows signature verification selected that exact file.
const installerName = /^(?:YY-\d{1,5}-\d{1,5}-)?orca-windows-setup(?:-arm64)?\.exe$/
const maxBytes = 64 * 1024
const project = fileURLToPath(new URL('../../../', import.meta.url))
const manifest = 'installation-manifest.json'

function validInstaller(item) {
  return typeof item?.fileName === 'string' && installerName.test(item.fileName) &&
    Number.isSafeInteger(item.size) && item.size > 0 &&
    (item.createdMs === undefined || (Number.isSafeInteger(item.createdMs) && item.createdMs > 0)) &&
    typeof item.sha256 === 'string' && /^[0-9a-f]{64}$/.test(item.sha256)
}

async function localDirectory(create) {
  const local = process.env.LOCALAPPDATA
  if (!local || !isAbsolute(local)) return
  const root = join(local, 'YY-Research')
  if (create) await mkdir(root, { recursive: true })
  if (!(await lstat(root)).isDirectory()) return
  return root
}

async function load(root) {
  const path = join(root, manifest)
  let info
  try { info = await lstat(path) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return { version: 1, installers: [], orca: { source: 'unknown' }, tinytex: { source: 'unknown' } }
  }
  if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) return
  const data = JSON.parse(await readFile(path, 'utf8'))
  if (data?.version === 1 && Array.isArray(data.installers) && data.installers.every(validInstaller) &&
      ['existing', 'yy', 'unknown'].includes(data.orca?.source) &&
      ['existing', 'unknown'].includes(data.tinytex?.source)) return data
}

export async function readInstallationManifest() {
  try {
    const root = await localDirectory(false)
    const data = root && await load(root)
    if (!data) return
    const current = []
    for (const item of data.installers) {
      if (!item.createdMs) continue
      const path = await installerPath(item.fileName)
      if (!path) continue
      const info = await lstat(path, { bigint: true }).catch(() => null)
      if (info?.isFile() && info.nlink === 1n && Number(info.size) === item.size &&
          Number(info.birthtimeMs) === item.createdMs) current.push(item)
    }
    return { ...data, installers: current }
  } catch { /* An unreadable manifest cannot establish ownership. */ }
}

async function installerPath(fileName) {
  const profile = process.env.USERPROFILE
  if (!profile || !isAbsolute(profile) || !installerName.test(fileName)) return
  const downloads = join(profile, 'Downloads')
  if ((await lstat(downloads).catch(() => null))?.isDirectory()) return join(downloads, fileName)
}

async function fingerprint({ fileName, before }) {
  const path = await installerPath(fileName)
  const unchanged = stat => stat.isFile() && stat.nlink === 1n && stat.size > 0n &&
    ['dev','ino','size','ctimeNs','mtimeNs','birthtimeNs'].every(key => before[key] === stat[key])
  if (!path || !unchanged(await lstat(path, { bigint: true }))) return
  // BigInt milliseconds truncate the FILETIME fraction just like the Windows cleanup wizard.
  const createdMs = Number(before.birthtimeMs)
  if (!Number.isSafeInteger(createdMs) || createdMs <= 0 || !Number.isSafeInteger(Number(before.size))) return
  const file = await open(path, 'r')
  try {
    if (!unchanged(await file.stat({ bigint: true }))) return
    const hash = createHash('sha256')
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
    if (!unchanged(await lstat(path, { bigint: true }))) return
    return { fileName, sha256: hash.digest('hex'), size: Number(before.size), createdMs }
  } finally { await file.close() }
}

async function found(roots, relative) {
  for (const root of roots) {
    if (!root || !isAbsolute(root)) continue
    const stat = await lstat(join(root, relative)).catch(() => null)
    if (stat?.isFile()) return true
  }
  return false
}

async function update({ orcaInstalled, orcaSource, download }) {
  const root = await localDirectory(true)
  if (!root) return false
  const data = await load(root)
  if (!data) return false // Keep malformed or newer versions intact.
  const previous = JSON.stringify(data)
  // A legacy receipt cannot establish ownership even when the name and hash match.
  data.installers = data.installers.filter(item => item.createdMs !== undefined)
  const { APPDATA, LOCALAPPDATA, ProgramData, ProgramFiles, ProgramW6432 } = process.env
  if (data.orca.source === 'unknown') {
    if (orcaSource === 'yy') data.orca.source = 'yy'
    else if (orcaInstalled || orcaSource === 'existing' ||
        await found([join(LOCALAPPDATA, 'Programs'), ProgramFiles, ProgramW6432, process.env['ProgramFiles(x86)']], 'Orca/Orca.exe')) {
      data.orca.source = 'existing'
    }
  }
  // Write links to TinyTeX's installer. Neither that link nor installing
  // LaTeX packages in a pre-existing distribution establishes ownership.
  if (data.tinytex.source === 'unknown' &&
      await found([APPDATA, LOCALAPPDATA, ProgramData, join(project, '.cache')], 'TinyTeX/bin/windows/pdflatex.exe')) {
    data.tinytex.source = 'existing'
  }
  if (download) {
    const item = await fingerprint(download)
    if (!item) return false
    data.installers = data.installers.filter(old => old.fileName !== item.fileName)
    data.installers.push(item)
  }
  const value = JSON.stringify(data)
  if (Buffer.byteLength(value) > maxBytes) return false
  const path = join(root, manifest)
  if (previous === value && await lstat(path).catch(() => null)) return true
  const temp = path + '.' + randomUUID() + '.tmp'
  await writeFile(temp, value, { flag: 'wx', mode: 0o600 })
  try { await rename(temp, path) } finally { await unlink(temp).catch(() => {}) }
  return true
}

// A missing receipt means "keep". Recording must never turn a successful
// third-party installation into a failure or a retry of its wizard.
let pending = Promise.resolve()
export function observeInstallations(observation = {}) {
  if (process.platform !== 'win32') return Promise.resolve(false)
  pending = pending.then(() => update(observation)).catch(() => false)
  return pending
}
