import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

// Build from the final, isolated staging tree. No user-writable inventory can
// add a path to this binary after extraction.
export function buildUninstaller({root, folder, stage, csc}) {
  const inventory = join(stage, 'yy-inventory.txt')
  const files = []
  function visit(path) {
    const stat = lstatSync(path)
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) visit(join(path,name))
    } else {
      if (!stat.isFile()) throw Error('卸载清单不接受链接。')
      const name = relative(folder,path)
      if (/[\r\n:]/.test(name)) throw Error('无法收录文件名。')
      files.push(createHash('sha256').update(readFileSync(path)).digest('hex')+' '+name)
    }
  }
  visit(folder)
  writeFileSync(inventory,files.sort().join('\n'))
  execFileSync(csc, [
    '/nologo','/codepage:65001','/target:winexe','/optimize+','/out:'+join(folder,'Uninstall.exe'),
    '/r:System.Drawing.dll','/r:System.Windows.Forms.dll','/r:System.Web.Extensions.dll','/r:System.Security.dll',
    '/resource:'+inventory+',yy.inventory',
    ...['Cleanup','TinyTeX','Runner','Wizard','Launcher'].map(name=>join(root,'scripts/uninstall',name+'.cs')),
  ],{windowsHide:true,stdio:'inherit'})
}
