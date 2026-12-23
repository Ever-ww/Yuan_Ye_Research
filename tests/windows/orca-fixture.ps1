$ErrorActionPreference = 'Stop'
$helper = Join-Path $PSScriptRoot '..\..\backend\src\orca\windows.ps1'
$env:USERPROFILE = 'C:\YYFixture'
$env:LOCALAPPDATA = 'C:\YYFixture\Local'
$env:PROCESSOR_ARCHITECTURE = 'AMD64'
$env:PROCESSOR_ARCHITEW6432 = ''
$standard = 'C:\YYFixture\Local\Programs\Orca\Orca.exe'
$custom = 'C:\YYFixture\Custom Folder\Orca.exe'
$companion = 'C:\YYFixture\Custom Folder\resources\bin\orca.exe'
$companionVersion = '1.4.305'
$x64 = 'C:\YYFixture\Downloads\orca-windows-setup.exe'
$arm64 = 'C:\YYFixture\Downloads\orca-windows-setup-arm64.exe'
$alternate = 'C:\YYFixture\Downloads\YY-10-20-orca-windows-setup-arm64.exe'
$launches = [System.Collections.Generic.List[string]]::new()
$nodeLaunches = [System.Collections.Generic.List[bool]]::new()
$startOptions = [System.Collections.Generic.List[object]]::new()
$env:ELECTRON_RUN_AS_NODE = '1'

# These substitutes apply only to the child PowerShell test process.
function Get-Process {
    param($Name, $Id)
    if ($Id) {
        if ($Id -eq $listener.Id) { return $listener }
        return
    }
    $session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    if ($listener -and !$listener.HasExited) { return $listener }
    if ($running) { [pscustomobject]@{ Path = $custom; SessionId = $session; MainWindowHandle = [IntPtr]123 } }
    if ($background) {
        [pscustomobject]@{ Id = 7220; Path = $custom; SessionId = $session; MainWindowHandle = [IntPtr]::Zero }
        [pscustomobject]@{ Path = $custom; SessionId = $session + 1; MainWindowHandle = [IntPtr]456 }
    }
}
# Before either launch the web port is free. A crash handler may outlive
# desktop exit but must not block a fresh backend.
function Get-NetTCPConnection {}
function Get-CimInstance {
    param($Filter)
    if ($Filter -eq 'ProcessId = 7220') {
        [pscustomobject]@{ ProcessId = 7220; CommandLine = '"' + $custom + '" --type=crashpad-handler' }
    }
}
function Get-ItemProperty {
    param($Path)
    if ($registered -and $Path -like 'HKLM:\Software\WOW6432Node\*') {
        [pscustomobject]@{ DisplayName = 'Orca'; DisplayIcon = '"' + $custom + '",0' }
    }
}
function Test-Path {
    param($LiteralPath)
    if ($denied -and $LiteralPath -eq $standard) { throw [System.UnauthorizedAccessException]::new() }
    $LiteralPath -in $files
}
function Get-ChildItem {
    param($LiteralPath, $Filter)
    if ($alternate -in $files -and (Split-Path -Leaf $alternate) -like $Filter) {
        [pscustomobject]@{ FullName = $alternate }
    }
}
function Get-Item {
    param($LiteralPath)
    $productVersion = if ($LiteralPath -eq $companion) { $companionVersion } else { '1.4.0.0' }
    [pscustomobject]@{ VersionInfo = @{ ProductName = 'Orca'; ProductVersion = $productVersion } }
}
function Get-AuthenticodeSignature {
    param($LiteralPath)
    if ($LiteralPath -eq $locked) { throw 'File is locked' }
    $certificate = [pscustomobject]@{}
    $certificate | Add-Member -MemberType ScriptMethod -Name GetNameInfo -Value { 'SignPath Foundation' }
    $status = if ($LiteralPath -in $trusted) { 'Valid' } else { 'NotSigned' }
    [pscustomobject]@{ Status = $status; SignerCertificate = $certificate }
}
function Start-Process {
    param($FilePath, [switch]$PassThru, [string[]]$ArgumentList, [string]$WindowStyle)
    $launches.Add($FilePath)
    if ($simulateSetup) {
        $script:files += @($standard, 'C:\YYFixture\Local\Programs\Orca\resources\app.asar')
        $script:trusted += $standard
    }
    $nodeLaunches.Add([bool]$env:ELECTRON_RUN_AS_NODE)
    $startOptions.Add(@{ args = $ArgumentList -join ' '; style = $WindowStyle })
    if ($PassThru) {
        $process = [pscustomobject]@{ ExitCode = $wizardStatus; Id = 7213; StartTime = [DateTime]::new(638921997000000000, [DateTimeKind]::Utc) }
        $process | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value {}
        return $process
    }
}

function Read-OrcaState { & $helper -Action detect | ConvertFrom-Json }
function Read-OrcaInfo { & $helper -Action info | ConvertFrom-Json }
$cases = @{}
$files = @()
$cases.absent = Read-OrcaState
$cases.infoAbsent = Read-OrcaInfo
& $helper -Action desktop
$cases.desktopAbsent = $LASTEXITCODE
$denied = $true
& $helper -Action detect
$cases.denied = $LASTEXITCODE
& $helper -Action info
$cases.infoDenied = $LASTEXITCODE
& $helper -Action desktop
$cases.desktopDenied = $LASTEXITCODE
$denied = $false
$files = @($standard, 'C:\YYFixture\Local\Programs\Orca\resources\app.asar')
$cases.standard = Read-OrcaState
$files = @($custom, 'C:\YYFixture\Custom Folder\resources\app.asar')
$registered = $true
$cases.custom = Read-OrcaState
& $helper -Action start
$cases.failedStart = $LASTEXITCODE
& $helper -Action info
$cases.infoUntrusted = $LASTEXITCODE
& $helper -Action desktop
$cases.desktopUntrusted = $LASTEXITCODE
$trusted = @($custom)
$cases.missingCompanion = Read-OrcaInfo
$files += $companion
$cases.untrustedCompanion = Read-OrcaInfo
$trusted += $companion
$cases.exactVersion = Read-OrcaInfo
$companionVersion = '1.4.306-rc.2'
$cases.previewVersion = Read-OrcaInfo
$companionVersion = 'bad version'
$cases.malformedVersion = Read-OrcaInfo
$cases.started = & $helper -Action start
$registered = $false
$running = $true
$cases.active = Read-OrcaState
& $helper -Action start
$running = $false
$background = $true
$cases.afterClose = Read-OrcaState
$null = & $helper -Action start
$background = $false

# Stop tests never operate on real processes, sockets or the Windows process table.
$listener = [pscustomobject]@{
    ProcessName = 'Orca'; Id = 7213; Path = $custom; MainWindowHandle = [IntPtr]::Zero
    SessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    StartTime = [DateTime]::new(638921997000000000, [DateTimeKind]::Utc)
    HasExited = $false; Handle = [IntPtr]123; KillCount = 0
}
$listener | Add-Member -MemberType ScriptMethod -Name Refresh -Value {}
$listener | Add-Member -MemberType ScriptMethod -Name Kill -Value { $this.KillCount++; $this.HasExited = $true }
$listener | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { return $this.HasExited }
function Get-CimInstance {
    param($ClassName, $Filter, $Property)
    if ($Filter -eq 'ProcessId = 7213' -and $Property -contains 'CommandLine') {
        $prefix = if ($matchesServe) { '' } else { '--user-data-dir=C:\Other ' }
        [pscustomobject]@{ ProcessId = 7213; CommandLine = '"' + $custom + '" ' + $prefix + $startOptions[0].args + ' ' }
    }
}
function Invoke-CimMethod {
    [pscustomobject]@{ ReturnValue = 0; Sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
}
function Get-NetTCPConnection {
    if ($script:delayListener) {
        $script:delayListener = $false
        return
    }
    if (!$listener.HasExited) { [pscustomobject]@{ OwningProcess = $owner; LocalAddress = $address; LocalPort = 6768 } }
}
$registered = $true
$matchesServe = $true
$address = '127.0.0.1'
$owner = 7213
& $helper -Action desktop
$cases.desktopFromServe = $LASTEXITCODE
& $helper -Action inspect -Instance $cases.started
$cases.inspected = $LASTEXITCODE
& $helper -Action stop -Instance '7213-638921997000000001'
$cases.reusedPid = $LASTEXITCODE
$listener.MainWindowHandle = [IntPtr]123
& $helper -Action stop -Instance $cases.started
$cases.visible = $LASTEXITCODE
& $helper -Action release -Instance $cases.started
$cases.releaseVisible = $LASTEXITCODE
$listener.MainWindowHandle = [IntPtr]::Zero
$matchesServe = $false
& $helper -Action stop -Instance $cases.started
$cases.otherCommand = $LASTEXITCODE
$matchesServe = $true
$owner = 1234
& $helper -Action stop -Instance $cases.started
$cases.otherOwner = $LASTEXITCODE
& $helper -Action release -Instance $cases.started
$cases.releaseOtherOwner = $LASTEXITCODE
$owner = 7213
$address = '0.0.0.0'
& $helper -Action stop -Instance $cases.started
$cases.otherAddress = $LASTEXITCODE
$address = '127.0.0.1'
$trusted = @()
& $helper -Action stop -Instance $cases.started
$cases.untrusted = $LASTEXITCODE
$trusted = @($custom)
$cases.beforeStop = $listener.KillCount
& $helper -Action stop -Instance $cases.started
$cases.stopped = $LASTEXITCODE
$cases.afterStop = $listener.KillCount
$listener.HasExited = $false
$listener.StartTime = [DateTime]::UtcNow
$script:delayListener = $true
& $helper -Action release -Instance ('7213-' + $listener.StartTime.Ticks)
$cases.delayedRelease = $LASTEXITCODE
$cases.afterRelease = $listener.KillCount
$registered = $false
$files = @($x64)
$trusted = @($x64)
$cases.validX64 = Read-OrcaState
$env:PROCESSOR_ARCHITEW6432 = 'ARM64'
$cases.wrongArch = Read-OrcaState
$files = @($arm64)
$cases.invalid = Read-OrcaState
& $helper -Action install
$cases.failedInstall = $LASTEXITCODE
$files += $alternate
$trusted = @($alternate)
$locked = $arm64
$cases.altArm64 = Read-OrcaState
$wizardStatus = 1
& $helper -Action install
$cases.cancelledInstall = $LASTEXITCODE
$wizardStatus = 0
& $helper -Action install
$cases.completedInstall = $LASTEXITCODE
$env:PROCESSOR_ARCHITEW6432 = 'x86'
$cases.unsupported = Read-OrcaState
& $helper -Action info
$cases.infoUnsupported = $LASTEXITCODE
& $helper -Action desktop
$cases.desktopUnsupported = $LASTEXITCODE
$cases.launches = $launches.ToArray()
$cases.nodeLaunches = $nodeLaunches.ToArray()
$cases.startOptions = $startOptions.ToArray()
$cases.callerMode = $env:ELECTRON_RUN_AS_NODE
$env:PROCESSOR_ARCHITEW6432 = 'ARM64'
$cases.verifiedDownload = & $helper -Action verify -Receipt
$cases.missingAfterWizard = & $helper -Action install -Receipt
$simulateSetup = $true
$cases.newInstallation = & $helper -Action install -Receipt
$simulateSetup = $false
$files += @($standard, 'C:\YYFixture\Local\Programs\Orca\resources\app.asar')
$trusted += $standard
$cases.existingInstallation = & $helper -Action install -Receipt
$cases | ConvertTo-Json -Depth 4 -Compress
