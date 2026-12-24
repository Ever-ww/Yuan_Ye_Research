$ErrorActionPreference = 'Stop'
$helper = Join-Path $PSScriptRoot '..\..\backend\src\orca\windows.ps1'
$env:LOCALAPPDATA = 'C:\YY Desktop Fixture'
$env:PROCESSOR_ARCHITECTURE = 'AMD64'
$env:PROCESSOR_ARCHITEW6432 = ''
$desktopPath = 'C:\YY Desktop Fixture\Programs\Orca\Orca.exe'
$instanceId = '7213-638921997000000000'
$launchTime = [DateTime]::new(638921997000000000, [DateTimeKind]::Utc)
$fixedCommand = '"' + $desktopPath + '" --serve --serve-bind 127.0.0.1 --serve-port 6768 --serve-no-pairing --serve-refuse-public'

# No real listener, application, executable signature, window or CLI is used.
function Test-Path {
    param($LiteralPath)
    $LiteralPath -in $desktopPath, 'C:\YY Desktop Fixture\Programs\Orca\resources\app.asar',
        'C:\YY Desktop Fixture\Programs\Orca\resources\bin\orca.exe'
}
function Get-ItemProperty {}
function Get-Item { [pscustomobject]@{ VersionInfo = @{ ProductName = 'Orca' } } }
function Get-AuthenticodeSignature {
    param($LiteralPath)
    $mock.signatures++
    if ($scenario -in 'replaced','desktopReplaced') { $mock.window.StartTime = $launchTime.AddTicks(1) }
    if ($scenario -eq 'reopened') { $mock.window.HasExited = $false }
    if ($scenario -eq 'windowOpens') { $mock.window.MainWindowHandle = [IntPtr]123 }
    if ($scenario -eq 'untrusted' -or ($scenario -eq 'badCompanion' -and $LiteralPath -ne $desktopPath)) {
        return [pscustomobject]@{ Status = 'NotSigned' }
    }
    $certificate = [pscustomobject]@{}
    $certificate | Add-Member ScriptMethod GetNameInfo { 'SignPath Foundation' }
    [pscustomobject]@{ Status = 'Valid'; SignerCertificate = $certificate }
}
function Get-Process {
    param($Name, $Id)
    if ($scenario -eq 'newMain' -and $mock.window.HasExited) {
        [pscustomobject]@{ SessionId = $mock.window.SessionId; Id = 7214; Path = $desktopPath }
    }
    if ($mock.window.HasExited -or ($Id -and $Id -ne $mock.window.Id)) { return }
    $mock.window
    if (!$Id -and $scenario -in 'duplicate', 'child', 'hiddenMain') {
        [pscustomobject]@{
            SessionId = $mock.window.SessionId; Id = 7214; Path = $desktopPath
            MainWindowHandle = [IntPtr][int]($scenario -eq 'duplicate')
        }
    }
}
function Get-CimInstance {
    param($Filter)
    if ($scenario -eq 'cimDenied') { throw 'CIM unavailable' }
    if ($Filter -match 'ProcessId = 7213') {
        [pscustomobject]@{ ProcessId = 7213; CommandLine = $mock.command }
    }
    if ($Filter -match 'ProcessId = 7214') {
        $argsSuffix = if ($scenario -eq 'child') { ' --type=renderer' } else { ' --serve' }
        [pscustomobject]@{ ProcessId = 7214; CommandLine = '"' + $desktopPath + '"' + $argsSuffix }
    }
}
function Invoke-CimMethod {
    param($MethodName)
    if ($MethodName -ne 'GetOwnerSid') { throw 'Unexpected WMI request' }
    $sid = if ($scenario -eq 'wrongUser') { 'other' } else { [Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
    [pscustomobject]@{ ReturnValue = 0; Sid = $sid }
}
function Get-NetTCPConnection {
    # The interlock reply is buffered. Only the port check after ReadLine
    # should see the simulated change, even if more checks are added earlier.
    if ($afterReply -and [Console]::In.Peek() -eq -1) { $scenario = $afterReply }
    if ($scenario -eq 'unconfirmed') { throw 'Unable to inspect port' }
    if ($scenario -in 'occupied', 'multiPort' -or ($scenario -eq 'newListener' -and $mock.window.HasExited)) {
        [pscustomobject]@{ LocalPort = 6768; OwningProcess = 7219; LocalAddress = '127.0.0.1' }
    }
    if ($scenario -eq 'exiting') { $mock.window.HasExited = $true }
    if (!$mock.window.HasExited -and $scenario -notin 'occupied', 'noListener', 'reopened') {
        $address = if ($scenario -eq 'wildcard') { '0.0.0.0' } else { '127.0.0.1' }
        $owner = if ($scenario -ne 'unknownOwner') { 7213 }
        [pscustomobject]@{ LocalPort = 6768; OwningProcess = $owner; LocalAddress = $address }
    }
}
function Start-Process {
    param($FilePath, $ArgumentList, $WindowStyle)
    $mock.starts++
    $mock.flags = $ArgumentList -join ' '
    [pscustomobject]@{ Id = 7222; StartTime = $launchTime.AddSeconds(2) }
}

function Invoke-Scenario($scenario, $operation, [switch]$idle, [string]$afterReply) {
    $mock = @{
        closes = 0; kills = 0; waitMs = 0; starts = 0; signatures = 0
        command = '"' + $desktopPath + '" '
        window = [pscustomobject]@{
            Path = $desktopPath; SessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
            ProcessName = 'Orca'; Id = 7213; MainWindowHandle = [IntPtr]123; StartTime = $launchTime
            Handle = [IntPtr]432; HasExited = $false
        }
    }
    $mock.window | Add-Member ScriptMethod CloseMainWindow {
        $mock.closes++
        if ($scenario -eq 'closeThrows') { throw 'Cannot close' }
        return $scenario -ne 'refused'
    }
    $mock.window | Add-Member ScriptMethod WaitForExit {
        param($timeoutMs)
        $mock.waitMs = $timeoutMs
        if ($scenario -eq 'timeout') { return $false }
        $mock.window.HasExited = $true
        return $true
    }
    $mock.window | Add-Member ScriptMethod Kill { $mock.kills++; throw 'Must not kill a desktop' }
    $mock.window | Add-Member ScriptMethod Refresh {
        if ($scenario -eq 'windowHides') { $mock.window.MainWindowHandle = [IntPtr]::Zero }
        if ($scenario -eq 'replacedAtClose') { $mock.window.StartTime = $launchTime.AddTicks(1) }
    }
    $params = @{ Action = $operation }
    if ($idle) { $params.AllowIdlePort = $true }
    if ($operation -in 'release', 'stop', 'inspect', 'desktop-close' -or $scenario -in 'promote', 'replaced', 'wrongId', 'desktopSwap') {
        $params.Instance = $instanceId
    }
    if ($scenario -in 'promote','serve','replaced','wrongId','windowOpens' -or
        ($scenario -eq 'wildcard' -and $operation -notin 'desktop-target', 'desktop-close')) { $mock.command = $fixedCommand }
    switch ($scenario) {
        'wrongId' { $params.Instance = '7213-638921997000000001' }
        'noId' { $params.Remove('Instance') }
        'wrongPath' { $mock.window.Path = 'C:\Elsewhere\Orca.exe' }
        'unknownPath' { $mock.window.Path = $null }
        'wrongSession' { $mock.window.SessionId++ }
        'unpinned' { $mock.command += '--serve --serve-port 6768' }
        'helper' { $mock.command += '--type=renderer' }
        'profile' { $mock.command += '--user-data-dir=C:\Elsewhere' }
        'hidden' { $mock.window.MainWindowHandle = [IntPtr]::Zero }
        'promote' { $mock.window.MainWindowHandle = [IntPtr]::Zero }
        'windowOpens' { $mock.window.MainWindowHandle = [IntPtr]::Zero }
        'reopened' { $mock.window.HasExited = $true }
        'free' { $mock.window.HasExited = $true }
    }
    if ($operation -eq 'start') {
        if ($scenario -in 'occupied','unconfirmed') { $mock.window.HasExited = $true }
        if ($scenario -in 'profile','cimDenied') { $mock.window.MainWindowHandle = [IntPtr]::Zero }
    }
    $global:LASTEXITCODE = 0
    if ($operation -eq 'desktop-close') {
        $originalIn = [Console]::In
        $originalOut = [Console]::Out
        $written = [IO.StringWriter]::new()
        $reply = if ($scenario -eq 'cancelled') { '' } else { $instanceId }
        try {
            [Console]::SetIn([IO.StringReader]::new($reply))
            [Console]::SetOut($written)
            $null = & $helper @params
            $code = $LASTEXITCODE
            $response = $written.ToString().Trim()
        } finally {
            [Console]::SetIn($originalIn)
            [Console]::SetOut($originalOut)
        }
    } else {
        $response = @(& $helper @params)
        $code = $LASTEXITCODE
        if ($operation -eq 'desktop-target') { $response = $response -join '' }
    }
    if (!$response.Count) { $response = $null }
    if ($response -and $operation -in 'pair-target','detect') { $response = $response | ConvertFrom-Json }
    [pscustomobject]@{
        code = $code; response = $response; closes = $mock.closes; starts = $mock.starts
        signatures = $mock.signatures; flags = $mock.flags; kills = $mock.kills; waitMs = $mock.waitMs
    }
}

$cases = @{}
foreach ($case in 'ok','child','serve','cimDenied','duplicate') { $cases["detect-$case"] = Invoke-Scenario $case detect }
foreach ($case in 'ok','child','hidden','serve','noListener','wrongPath','wrongUser','wrongSession','profile',
    'unpinned','helper','duplicate','hiddenMain','cimDenied','untrusted','occupied','multiPort','exiting','wildcard','free','unknownPath') {
    $cases["target-$case"] = Invoke-Scenario $case desktop-target
    $cases["desktop-$case"] = Invoke-Scenario $case desktop
    $cases["close-$case"] = Invoke-Scenario $case desktop-close
}
$cases['target-badCompanion'] = Invoke-Scenario badCompanion desktop-target
foreach ($case in 'ok','noListener','occupied','multiPort','unconfirmed','unknownOwner','serve','hidden',
    'wrongUser','wrongSession','profile','duplicate','hiddenMain','untrusted','badCompanion') {
    $cases["idle-target-$case"] = Invoke-Scenario $case desktop-target -idle
    $cases["idle-close-$case"] = Invoke-Scenario $case desktop-close -idle
}
foreach ($case in 'ok','occupied','multiPort','unconfirmed','unknownOwner') {
    $cases["recheck-$case"] = Invoke-Scenario noListener desktop-close -idle -afterReply $case
}
$cases['close-lostListener'] = Invoke-Scenario ok desktop-close -afterReply noListener
$cases['idle-close-replacedAtClose'] = Invoke-Scenario replacedAtClose desktop-close -idle
$cases['idle-close-cancelled'] = Invoke-Scenario cancelled desktop-close -idle
$cases['idle-pair'] = Invoke-Scenario serve pair-target -idle
$cases['idle-start'] = Invoke-Scenario free start -idle
$cases['idle-desktop'] = Invoke-Scenario ok desktop -idle
foreach ($case in 'noId','badCompanion','desktopReplaced','cancelled','windowHides','refused','closeThrows','timeout','newListener','newMain') {
    $cases["close-$case"] = Invoke-Scenario $case desktop-close
}
foreach ($case in 'promote','replaced','wrongId','desktopSwap') { $cases["desktop-$case"] = Invoke-Scenario $case desktop }
foreach ($case in 'ok','hidden','serve','occupied','reopened','free','profile','unconfirmed','cimDenied','unknownPath') {
    $cases["start-$case"] = Invoke-Scenario $case start
}
foreach ($case in 'ok','serve','wildcard','unpinned') { $cases["pair-$case"] = Invoke-Scenario $case pair-target }
foreach ($operation in 'release','stop','inspect') {
    foreach ($case in 'serve','windowOpens') { $cases["$operation-$case"] = Invoke-Scenario $case $operation }
}
$cases | ConvertTo-Json -Depth 4 -Compress
