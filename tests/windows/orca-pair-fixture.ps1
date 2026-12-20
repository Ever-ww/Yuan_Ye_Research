$ErrorActionPreference = 'Stop'
$helper = Join-Path $PSScriptRoot '..\..\backend\src\orca\windows.ps1'
$env:PROCESSOR_ARCHITECTURE = 'AMD64'
$env:PROCESSOR_ARCHITEW6432 = ''
$env:LOCALAPPDATA = 'C:\YY Test'
$desktop = 'C:\YY Test\Programs\Orca\Orca.exe'
$companion = 'C:\YY Test\Programs\Orca\resources\bin\orca.exe'
$files = @($desktop, 'C:\YY Test\Programs\Orca\resources\app.asar', $companion)
$trusted = @($desktop, $companion)
$listener = [pscustomobject]@{
    Path = $desktop; Id = 8102; ProcessName = 'Orca'; Handle = [IntPtr]123
    SessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    StartTime = [DateTime]::new(638921997000000000, [DateTimeKind]::Utc)
    HasExited = $false; MainWindowHandle = [IntPtr]::Zero
}
$addresses = @([pscustomobject]@{ LocalAddress = '127.0.0.1'; OwningProcess = 8102 })
$fixedCommand = '"' + $desktop + '" --serve --serve-bind 127.0.0.1 --serve-port 6768 --serve-no-pairing --serve-refuse-public'
$command = $fixedCommand

# These substitutes only inspect synthetic paths and processes. No application runs.
function Get-NetTCPConnection {
    param($State, $LocalPort)
    if ($State -ne 'Listen' -or $LocalPort -ne 6768) { throw 'Incorrect endpoint' }
    return $addresses
}
function Get-Process {
    param($Id)
    if ($Id -ne $listener.Id) { throw 'Unexpected PID' }
    return $listener
}
function Get-CimInstance {
    param($ClassName, $Filter, $Property)
    if ($ClassName -ne 'Win32_Process' -or $Filter -ne 'ProcessId = 8102' -or $Property -ne 'CommandLine') { throw 'Unexpected process' }
    [pscustomobject]@{ CommandLine = $command }
}
function Test-Path {
    param($LiteralPath)
    return $LiteralPath -in $files
}
function Get-ItemProperty { param($Path) }
function Get-Item {
    param($LiteralPath)
    [pscustomobject]@{ VersionInfo = @{ ProductName = 'Orca' } }
}
function Get-AuthenticodeSignature {
    param($LiteralPath)
    $cert = [pscustomobject]@{}
    $cert | Add-Member -MemberType ScriptMethod -Name GetNameInfo -Value { 'SignPath Foundation' }
    $status = if ($LiteralPath -in $trusted) { 'Valid' } else { 'NotSigned' }
    [pscustomobject]@{ Status = $status; SignerCertificate = $cert }
}
function Read-Target {
    $target = & $helper -Action pair-target
    if ($LASTEXITCODE -ne 0) { return $LASTEXITCODE }
    return $target | ConvertFrom-Json
}
$results = @{}
$results.serve = Read-Target
$listener.MainWindowHandle = [IntPtr]111
$command = '"' + $desktop + '"'
$results.desktop = Read-Target
$listener.MainWindowHandle = [IntPtr]::Zero
$command = $fixedCommand.Replace('--serve-bind 127.0.0.1 ', '')
$results.unpinned = Read-Target
$command = $fixedCommand
$addresses[0].LocalAddress = '0.0.0.0'
$results.wildcard = Read-Target
$addresses[0].LocalAddress = '192.0.2.1'
$results.otherInterface = Read-Target
$addresses[0].LocalAddress = '127.0.0.1'
$listener.Path = 'C:\Other\Orca.exe'
$results.otherPath = Read-Target
$listener.Path = $desktop
$listener.SessionId++
$results.otherSession = Read-Target
$listener.SessionId--
$trusted = @($companion)
$results.invalidDesktop = Read-Target
$trusted = @($desktop)
$results.invalidCompanion = Read-Target
$trusted = @($desktop, $companion)
$listener.HasExited = $true
$results.exited = Read-Target
$listener.HasExited = $false
$addresses += [pscustomobject]@{ LocalAddress = '0.0.0.0'; OwningProcess = 8103 }
$results.ambiguous = Read-Target
$results | ConvertTo-Json -Compress
