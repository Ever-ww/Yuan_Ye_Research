param([ValidateSet('CtrlC','Close')]$Action, [string]$Node, [string]$Nonce)
$ErrorActionPreference = 'Stop'
if (!$Nonce -or (Get-Content -LiteralPath 'dist\index.html' -Raw) -ne $Nonce) { throw 'Invalid fixture' }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TestConsole {
    [DllImport("kernel32.dll")] public static extern bool FreeConsole();
    [DllImport("kernel32.dll")] public static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll")] public static extern uint GetConsoleProcessList([Out] uint[] ids, uint size);
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    [DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool ignore);
    [DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint code, uint group);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint msg, IntPtr w, IntPtr l);
}
'@
$origin = 'http://127.0.0.1:' + $env:YY_PORT
$child = Start-Process -FilePath $Node -ArgumentList 'scripts\launch-yy.mjs' -WorkingDirectory $PWD -PassThru -WindowStyle Hidden
try {
    $null = $child.Handle
    for ($i = 0; $i -lt 80; $i++) {
        if ($child.HasExited) { throw 'Temporary launcher exited too early' }
        try { $body = Invoke-RestMethod "$origin/" -TimeoutSec 2 } catch { $body = '' }
        if ($body -eq $Nonce) { break }
        Start-Sleep -Milliseconds 100
    }
    if ($body -ne $Nonce) { throw 'Wrong test server' }
    $null = Invoke-RestMethod "$origin/api/orca/start" -Method Post -Headers @{Origin=$origin; 'X-YY-Action'='1'}
    for ($i = 0; $i -lt 100 -and !(Test-Path -LiteralPath '.cache\orca-serve.instance'); $i++) {
        Start-Sleep -Milliseconds 100
    }
    if (!(Test-Path -LiteralPath '.cache\orca-serve.instance')) { throw 'Mock backend was not launched' }
    $null = [TestConsole]::FreeConsole()
    if ($child.HasExited -or ![TestConsole]::AttachConsole($child.Id)) { throw 'Missing private test console' }
    try {
        $members = [uint32[]]::new(16)
        $count = [TestConsole]::GetConsoleProcessList($members, $members.Length)
        if ($count -ne 2 -or $PID -notin $members -or $child.Id -notin $members) { throw 'Console is not isolated' }
        if ($Action -eq 'CtrlC') {
            if (![TestConsole]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)) { throw 'Cannot isolate Ctrl+C' }
            if (![TestConsole]::GenerateConsoleCtrlEvent(0, 0)) { throw 'Cannot send test Ctrl+C' }
            Start-Sleep -Milliseconds 100
        } else {
            $window = [TestConsole]::GetConsoleWindow()
            if ($window -eq [IntPtr]::Zero) { throw 'Missing private window' }
        }
    } finally {
        $null = [TestConsole]::FreeConsole()
    }
    if ($Action -eq 'Close' -and !$child.HasExited) {
        if (![TestConsole]::PostMessage($window, 0x10, [IntPtr]::Zero, [IntPtr]::Zero)) { throw 'Cannot close test console' }
    }
    if (!$child.WaitForExit(12000)) { throw 'Test launcher did not exit' }
    for ($i = 0; $i -lt 100 -and !(Test-Path -LiteralPath 'release.log'); $i++) {
        Start-Sleep -Milliseconds 100
    }
    if (!(Test-Path -LiteralPath 'release.log')) { throw 'No backend cleanup notification' }
    Start-Sleep -Milliseconds 400
} finally {
    if (!$child.HasExited) { $child.Kill(); $null = $child.WaitForExit(5000) }
    $child.Dispose()
}
