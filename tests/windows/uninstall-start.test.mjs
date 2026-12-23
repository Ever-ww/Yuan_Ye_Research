import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createUninstall, uninstallRoute } from '../../backend/src/yy/uninstall.mjs'

// Use the actual Node -> Windows PowerShell pipes. The temporary wizard has no
// UI, no service access and no cleanup code. Only this disposable host exits.
if (process.argv[2] === '--fixture-host') {
  let opened = false, checked = false
  const handler = createUninstall({
    root: process.cwd(),
    check() { checked = true; return 'OK' },
    stop() { return checked ? 'OK' : 'ERROR' },
    exit() { process.exit(opened && checked ? 0 : 1) },
  })
  const host = '127.0.0.1:5173'
  await handler({
    method: 'POST', url: uninstallRoute,
    headers: { host, origin: 'http://' + host, 'x-yy-action': '1' },
  }, {
    writeHead(code) { assert.equal(code, 202) },
    end(body) { opened = JSON.parse(body).opened },
  })
  process.exitCode = 2
} else {
  test('Windows 设置打开向导，双向核对后临时宿主先退出，向导仍可完成工作', {
    skip: process.platform !== 'win32', timeout: 40000,
  }, async t => {
    const tmp = await mkdtempDisposable(join(tmpdir(), 'yy-wizard-'))
    t.after(() => tmp.remove())
    const root = join(tmp.path, 'YY 测试')
    const source = join(root, 'scripts', 'uninstall')
    await mkdir(source, { recursive: true })
    await copyFile(resolve(import.meta.dirname, '../../scripts/uninstall.ps1'), join(root, 'scripts/uninstall.ps1'))
    for (const name of ['Cleanup.cs', 'TinyTeX.cs', 'Runner.cs']) await writeFile(join(source, name), '')
    await writeFile(join(source, 'Wizard.cs'), fixtureSource())
    await promisify(execFile)(process.execPath, [import.meta.filename, '--fixture-host'], {
      cwd: root, windowsHide: true, timeout: 28000, env: { ...process.env, YY_LOG_LEVEL: 'off' },
    })
    const marker = join(root, 'finished')
    for (let step = 0; step < 60; step++) {
      if (await readFile(marker, 'utf8').catch(() => '') === 'OK') return
      await delay(100)
    }
    assert.fail('向导未能在临时宿主退出后完成握手')
  })
}

function fixtureSource() {
  return `
    using System;
    using System.Diagnostics;
    using System.IO;
    namespace YYRemoval {
        public static class Wizard {
            public static void Open(string app, string digest) {
                using (var host = Process.GetProcessById(int.Parse(Environment.GetEnvironmentVariable("YY_WIZARD_HOST")))) {
                    Console.WriteLine("OPEN");
                    foreach (var command in new[] {"CHECK", "STOP"}) {
                        Console.WriteLine(command);
                        Console.Out.Flush();
                        if (Console.ReadLine() != "OK") throw new InvalidOperationException();
                    }
                    if (!host.WaitForExit(5000)) throw new TimeoutException();
                    File.WriteAllText(Path.Combine(app, "finished"), "OK");
                }
            }
        }
    }`
}
