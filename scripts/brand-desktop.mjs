import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { Data, NtExecutable, NtExecutableResource, Resource } from 'resedit'

// Windows Explorer and the taskbar pick different sizes from the same icon group.
function icons(logo) {
  const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const pngs = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Drawing
    $src = [Drawing.Image]::FromFile($env:YY_BUILD_LOGO)
    $side = [Math]::Min($src.Width, $src.Height)
    foreach ($n in 16,24,32,48,64,128,256) {
      $out = [Drawing.Bitmap]::new($n,$n)
      $g = [Drawing.Graphics]::FromImage($out)
      $g.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.DrawImage($src,[Drawing.Rectangle]::new(0,0,$n,$n),($src.Width-$side)/2,($src.Height-$side)/2,$side,$side,[Drawing.GraphicsUnit]::Pixel)
      $stream = [IO.MemoryStream]::new()
      $out.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
      [Convert]::ToBase64String($stream.ToArray())
      $stream.Dispose()
      $g.Dispose()
      $out.Dispose()
    }
    $src.Dispose()
  `], { env: { ...process.env, YY_BUILD_LOGO: logo }, windowsHide: true, encoding: 'ascii' })
  return pngs.trim().split(/\r?\n/).map(line => {
    const bytes = Buffer.from(line, 'base64')
    return Data.RawIconItem.from(bytes, bytes.readUInt32BE(16), bytes.readUInt32BE(20), 32)
  })
}

// Only the staged application copy is branded. The finished build is unsigned.
export function brandDesktop(target, logo, version) {
  const app = NtExecutable.from(readFileSync(target), { ignoreCert: true })
  const resources = NtExecutableResource.from(app)
  const group = Resource.IconGroupEntry.fromEntries(resources.entries)[0]
  Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, icons(logo))
  const info = Resource.VersionInfo.fromEntries(resources.entries)[0]
  info.setFileVersion(version)
  info.setProductVersion(version)
  for (const locale of info.getAllLanguagesForStringValues()) {
    info.setStringValues(locale, {
      ProductName: 'YY-Research', CompanyName: 'YY-Research', FileDescription: 'YY-Research 科研工作台',
      InternalName: basename(target), OriginalFilename: basename(target),
    })
  }
  info.outputToResourceEntries(resources.entries)
  resources.outputResource(app)
  writeFileSync(target, Buffer.from(app.generate()))
}
