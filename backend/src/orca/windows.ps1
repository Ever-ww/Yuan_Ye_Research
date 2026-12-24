param(
    [Parameter(Mandatory)][ValidateSet('detect', 'info', 'desktop', 'start', 'verify', 'install', 'inspect', 'stop', 'release', 'pair-target', 'desktop-target', 'desktop-close')][string]$Action,
    [ValidatePattern('^[1-9][0-9]{0,9}-[0-9]{18,19}$')][string]$Instance,
    [switch]$Receipt,
    [switch]$AgentInput,
    [switch]$AllowIdlePort
)
$ErrorActionPreference = 'Stop'
if ($AllowIdlePort -and $Action -notin 'desktop-target', 'desktop-close') { exit 18 }
$script:accessDenied = $false
$serveArgs = @(
    '--serve', '--serve-bind', '127.0.0.1', '--serve-port', '6768',
    '--serve-no-pairing', '--serve-refuse-public'
)

function Test-OrcaDesktop([string]$Path) {
    # Exclude the daemon's private copy and Microsoft's unrelated Orca.exe.
    if ($Path -notmatch '^[A-Z]:\\.*\\Orca\.exe$' -or $Path -match '\\daemon-host-profiles\\') { return $false }
    try {
        $exe = Test-Path -LiteralPath $Path -PathType Leaf -ErrorAction Stop
        if (!$exe) { return $false }
        $asar = Join-Path (Split-Path -Parent $Path) 'resources\app.asar'
        $present = Test-Path -LiteralPath $asar -PathType Leaf -ErrorAction Stop
        return $present
    } catch [System.UnauthorizedAccessException] {
        $script:accessDenied = $true
        return $false
    } catch [System.Management.Automation.DriveNotFoundException] {
        return $false
    }
}

function Find-OrcaDesktop {
    foreach ($directory in @(($env:LOCALAPPDATA + '\Programs'), $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramW6432)) {
        if (!$directory) { continue }
        $candidate = Join-Path $directory 'Orca\Orca.exe'
        if (Test-OrcaDesktop $candidate) { return $candidate }
    }
    foreach ($hive in 'HKCU:', 'HKLM:') {
        foreach ($view in 'Software', 'Software\WOW6432Node') {
            $key = "$hive\$view\Microsoft\Windows\CurrentVersion\Uninstall\*"
            $apps = Get-ItemProperty -Path $key -ErrorAction SilentlyContinue
            foreach ($app in $apps) {
                if ($app.DisplayName -ne 'Orca') { continue }
                if ($app.InstallLocation -match '^[A-Z]:\\') {
                    $candidate = [System.IO.Path]::Combine($app.InstallLocation, 'Orca.exe')
                    if (Test-OrcaDesktop $candidate) { return $candidate }
                }
                if ($app.DisplayIcon) {
                    $candidate = ($app.DisplayIcon -replace ',\s*-?\d+$', '').Trim('"')
                    if (Test-OrcaDesktop $candidate) { return $candidate }
                }
            }
        }
    }
}

function Test-OrcaSignature([string]$Path) {
    if (!(Test-Path -LiteralPath $Path -PathType Leaf -ErrorAction SilentlyContinue)) { return $false }
    try {
        $signature = Get-AuthenticodeSignature -LiteralPath $Path
        $simpleName = [System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName
        return $signature.Status -eq 'Valid' -and
            $signature.SignerCertificate.GetNameInfo($simpleName, $false) -eq 'SignPath Foundation' -and
            (Get-Item -LiteralPath $Path).VersionInfo.ProductName -eq 'Orca'
    } catch {
        # A damaged or locked copy should not block a verified replacement.
        return $false
    }
}

function Get-OrcaDesktopVersion([string]$Path) {
    # The desktop EXE can report 1.4.0.0 for multiple releases. Read the exact
    # version from its signed companion launcher without running the CLI.
    $launcher = Join-Path (Split-Path -Parent $Path) 'resources\bin\orca.exe'
    if (!(Test-OrcaSignature $launcher)) { return $null }
    $version = (Get-Item -LiteralPath $launcher -ErrorAction SilentlyContinue).VersionInfo.ProductVersion
    if ($version.Length -le 64 -and $version -cmatch '\A[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.+-]+)?\z') {
        return $version
    }
    return $null
}

function Start-OrcaProgram([string]$Path, [switch]$Serve, [scriptblock]$BeforeLaunch) {
    $launch = @{
        FilePath = $Path
        WorkingDirectory = Split-Path -Parent $Path
        PassThru = $true
    }
    if ($Serve) {
        # Native serve mode skips the desktop UI. Only the user's existing pairings apply.
        $launch.ArgumentList = $serveArgs
        $launch.WindowStyle = 'Hidden'
    }
    # Editor terminals can otherwise make Electron run as Node instead of starting Orca.
    $inherited = $env:ELECTRON_RUN_AS_NODE
    $originalPath = $env:Path
    try {
        $env:ELECTRON_RUN_AS_NODE = $null
        # Only this private helper receives the path, after verification. Keep
        # Start-Process so a long-lived server does not inherit Node's pipes.
        $childPath = $null
        if ($Serve -and $AgentInput) {
            $line = [Console]::In.ReadLine()
            if ($line) { $childPath = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) }
        }
        # Discovery and signature checks can outlive a competing desktop startup.
        # Check again before starting, using the helper's own search path.
        if ($BeforeLaunch) {
            try { & $BeforeLaunch } catch { exit 18 }
        }
        if ($childPath -and $childPath.Length -lt 32767 -and $childPath -notmatch '[\x00\r\n]') {
            $env:Path = $childPath
        }
        return Start-Process @launch
    } finally {
        if ($Serve -and $AgentInput) { $env:Path = $originalPath }
        $env:ELECTRON_RUN_AS_NODE = $inherited
    }
}

function Get-OrcaInstanceId($Process) {
    return '{0}-{1}' -f $Process.Id, $Process.StartTime.ToUniversalTime().Ticks
}

function Test-OrcaServeCommand($Server) {
    # Compare the exact launch flags locally. PowerShell can append a trailing space.
    $line = (Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $($Server.Id)" -Property CommandLine).CommandLine
    $flags = $serveArgs -join ' '
    $expected = @('"' + $Server.Path + '" ' + $flags; $Server.Path + ' ' + $flags)
    return $line -and $line.Trim() -in $expected
}

function Get-OrcaPairTarget {
    # --address only sets the advertised address. Pairing an unpinned desktop
    # can widen its listener, so verify the fixed serve binding before calling the CLI.
    $listeners = @(Get-NetTCPConnection -State Listen -LocalPort 6768 -ErrorAction Stop)
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1') { exit 18 }
    $server = Get-Process -Id $listeners[0].OwningProcess -ErrorAction Stop
    if ($server.ProcessName -ne 'Orca' -or $server.SessionId -ne $session) { exit 18 }
    $null = $server.Handle
    $path = Find-OrcaDesktop
    if (!$path -and $script:accessDenied) { exit 15 }
    if (!$path -or $server.Path -ne $path) { exit 18 }
    if (!(Test-OrcaServeCommand $server)) { exit 18 }
    $launcher = Join-Path (Split-Path -Parent $path) 'resources\bin\orca.exe'
    if (!(Test-OrcaSignature $path) -or !(Test-OrcaSignature $launcher)) { exit 12 }
    if ($server.HasExited) { exit 18 }
    [pscustomobject]@{ launcher = $launcher; instance = Get-OrcaInstanceId $server }
}

function Get-OrcaCandidates([switch]$Strict) {
    foreach ($candidate in @(Get-Process -Name Orca -ErrorAction SilentlyContinue)) {
        if ($candidate.SessionId -ne $session) { continue }
        if ($Strict -and !$candidate.Path) { throw 'Unidentified Orca process' }
        if (Test-OrcaDesktop $candidate.Path) { $candidate }
        if ($Strict -and $script:accessDenied) { throw 'Inaccessible Orca process' }
    }
}

function Get-OrcaMainProcesses($Candidates) {
    if (!$Candidates) { return }
    # One CIM query for this installation's processes. Ignore Chromium helpers
    # (including crash handlers that can linger after exit), not unknown mains.
    $filter = ($Candidates | ForEach-Object { "ProcessId = $($_.Id)" }) -join ' OR '
    $rows = @(Get-CimInstance -ClassName Win32_Process -Filter $filter -Property ProcessId,CommandLine -ErrorAction Stop)
    if ($rows.Count -ne @($Candidates).Count) { throw 'Process list changed' }
    $rows | Where-Object { $_.CommandLine -notmatch '^\s*(?:"[^"]+"|.+?\.exe)\s+--type=[\w-]+(?:\s|$)' }
}

function Get-OrcaListeners {
    Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $_.LocalPort -eq 6768 }
}

function Test-OrcaDesktopPort($App, [bool]$Desktop) {
    try { $listeners = @(Get-OrcaListeners) } catch { return $false }
    # A visible desktop can predate its Web service. Switching it without
    # a listener requires a separate opt-in after the Web probe failed.
    if (!$listeners.Count) { return $Desktop -and ($Action -eq 'desktop' -or $AllowIdlePort) }
    return $listeners.Count -eq 1 -and $listeners[0].OwningProcess -eq $App.Id -and
        ($Desktop -or $listeners[0].LocalAddress -eq '127.0.0.1')
}

# Activation reuses Electron's existing single-instance owner. Keep unknown
# modes, custom profiles and other users outside this integration.
function Get-OrcaDesktopTarget([string]$Path) {
    $candidates = @(Get-OrcaCandidates -Strict)
    $mains = @(Get-OrcaMainProcesses $candidates)
    if ($mains.Count -ne 1) { exit 18 }
    $main = $mains[0]
    $app = $candidates | Where-Object { $_.Id -eq $main.ProcessId }
    if (!$app -or $app.Path -ne $Path) { exit 18 }
    $null = $app.Handle
    if ($Instance -and (Get-OrcaInstanceId $app) -ne $Instance) { exit 16 }
    $identity = Invoke-CimMethod -InputObject $main -MethodName GetOwnerSid -ErrorAction Stop
    if ($identity.ReturnValue -ne 0 -or $identity.Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { exit 18 }
    $desktop = $main.CommandLine -and $main.CommandLine.Trim() -in @($Path; '"' + $Path + '"')
    $switchTarget = $Action -in 'desktop-target', 'desktop-close'
    if ($switchTarget) {
        if (!$desktop -or [long]$app.MainWindowHandle -eq 0) { exit 18 }
    } elseif ($desktop) {
        if ($Instance) { exit 16 }
    } elseif (!(Test-OrcaServeCommand $app)) { exit 18 }
    if (!(Test-OrcaDesktopPort $app $desktop)) { exit 18 }
    if ($app.HasExited) { exit 18 }
    return $app
}

function Close-OrcaDesktopWindow($App) {
    # This private pipe needs a live browser request even after the slow
    # signature checks. Only request a normal close, never retry or force it.
    [Console]::Out.WriteLine($Instance)
    [Console]::Out.Flush()
    if ([Console]::In.ReadLine() -cne $Instance) { exit 16 }
    if (!(Test-OrcaDesktopPort $App $true)) { exit 18 }
    $App.Refresh()
    if ($App.HasExited -or [long]$App.MainWindowHandle -eq 0 -or (Get-OrcaInstanceId $App) -ne $Instance) { exit 16 }
    if (!$App.CloseMainWindow() -or !$App.WaitForExit(15000)) { exit 19 }
    if (!$App.HasExited -or (Get-OrcaListeners) -or (Get-OrcaMainProcesses (Get-OrcaCandidates -Strict))) { exit 19 }
    [Console]::Out.WriteLine('closed')
}

function Get-ManagedOrca {
    if (!$Instance) { return }
    $ownerId = [int]($Instance.Split('-')[0])
    $server = Get-Process -Id $ownerId -ErrorAction SilentlyContinue
    if (!$server -or $server.ProcessName -ne 'Orca' -or $server.SessionId -ne $session) { return }
    # Keep a handle to this particular process across checks and termination, even if its PID is reused.
    $null = $server.Handle
    if ((Get-OrcaInstanceId $server) -ne $Instance) { return }
    $wasVisible = [long]$server.MainWindowHandle -ne 0
    if ($wasVisible -and $Action -ne 'release') { return }
    if ($server.Path -ne (Find-OrcaDesktop) -or !(Test-OrcaSignature $server.Path)) { return }

    if (!(Test-OrcaServeCommand $server)) { return }
    # Closing YY immediately after Start can precede Electron binding its listener.
    # Wait only for the original launch window. Never retry a termination.
    $deadline = $server.StartTime.ToUniversalTime().AddSeconds(30)
    do {
        $listeners = @(Get-OrcaListeners)
        if ($listeners.Count -or $Action -ne 'release' -or [DateTime]::UtcNow -ge $deadline) { break }
        if ($server.HasExited) { return }
        Start-Sleep -Milliseconds 300
    } while ($true)
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1' -or
        $listeners[0].OwningProcess -ne $ownerId) { return }
    $server.Refresh()
    if ($server.HasExited) { return }
    if ($wasVisible -or [long]$server.MainWindowHandle -ne 0) {
        # Exiting YY must leave an activated desktop to its user.
        if ($Action -eq 'release') { exit 0 }
        return
    }
    return $server
}

function Find-OrcaInstaller {
    $downloads = Join-Path $env:USERPROFILE 'Downloads'
    $defaultPath = Join-Path $downloads $asset
    if (Test-OrcaSignature $defaultPath) { return $defaultPath }
    # download-orca.cmd gives the replacement a unique name if the default is occupied.
    $copies = Get-ChildItem -LiteralPath $downloads -File -Filter "YY-*-*-$asset" -ErrorAction SilentlyContinue
    foreach ($copy in $copies) {
        if (Test-OrcaSignature $copy.FullName) { return $copy.FullName }
    }
}

$architecture = $env:PROCESSOR_ARCHITECTURE
if ($env:PROCESSOR_ARCHITEW6432) { $architecture = $env:PROCESSOR_ARCHITEW6432 }
$asset = switch ($architecture) {
    'AMD64' { 'orca-windows-setup.exe' }
    'ARM64' { 'orca-windows-setup-arm64.exe' }
}
if (!$asset -and $Action -ne 'detect') { exit 10 }

if ($Action -eq 'verify' -or $Action -eq 'install') {
    $installer = Find-OrcaInstaller
    if (!$installer) { exit 13 }
    if ($Receipt -and $Action -eq 'verify') { [System.IO.Path]::GetFileName($installer) }
    if ($Action -eq 'install') {
        if ($Receipt) {
            $previous = Find-OrcaDesktop
            $uncertain = $script:accessDenied
        }
        $setup = Start-OrcaProgram $installer
        # Do not wait for the Orca app if the wizard starts it on completion.
        $setup.WaitForExit()
        if ($setup.ExitCode -ne 0) { exit 14 }
        # Closing the wizard is not enough to establish a new installation.
        if ($Receipt) {
            $installed = Find-OrcaDesktop
            if ($previous) { 'existing' }
            elseif (!$uncertain -and $installed -and (Test-OrcaSignature $installed)) { 'yy' }
            else { 'unknown' }
        }
    }
    exit 0
}

$session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
if ($Action -eq 'pair-target') {
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    try { Get-OrcaPairTarget | ConvertTo-Json -Compress } catch { exit 18 }
    exit 0
}
if ($Action -in 'desktop-target', 'desktop-close', 'desktop') {
    if ($Action -eq 'desktop-close' -and !$Instance) { exit 16 }
    $path = Find-OrcaDesktop
    if (!$path -and $script:accessDenied) { exit 15 }
    if (!$path) { exit 11 }
    if (!(Test-OrcaSignature $path)) { exit 12 }
    if ($Action -ne 'desktop') {
        # A missing or untrusted companion would make pairing impossible.
        $launcher = Join-Path (Split-Path -Parent $path) 'resources\bin\orca.exe'
        if (!(Test-OrcaSignature $launcher)) { exit 12 }
    }
    try { $app = Get-OrcaDesktopTarget $path } catch { exit 18 }
    if ($Action -eq 'desktop-target') { Get-OrcaInstanceId $app }
    if ($Action -eq 'desktop-close') {
        try { Close-OrcaDesktopWindow $app } catch { exit 19 }
    }
    if ($Action -eq 'desktop') { $null = Start-OrcaProgram $path }
    exit 0
}
if ($Action -in 'inspect', 'stop', 'release') {
    $managed = Get-ManagedOrca
    if (!$managed) { exit 16 }
    if ($Action -in 'stop', 'release') {
        # No desktop window or attached Ctrl+C console. End this process only, never a tree.
        $managed.Kill()
        if (!$managed.WaitForExit(10000)) { exit 17 }
        if (Get-OrcaListeners) { exit 17 }
    }
    exit 0
}
$candidates = @(Get-OrcaCandidates)
# The crash handler can outlive the desktop, using the very same executable.
# Polling remains cheap. The launch guard checks hidden mains and the port.
$active = $candidates | Where-Object { [long]$_.MainWindowHandle -ne 0 } | Select-Object -First 1
$executable = if ($active) { $active.Path } else { Find-OrcaDesktop }
if (!$executable -and $candidates.Count) { $executable = $candidates[0].Path }
if (!$executable -and $script:accessDenied) { exit 15 }
if ($Action -eq 'detect') {
    [pscustomobject]@{
        supported = [bool]$asset
        running = [bool]$active
        installed = [bool]$executable
        downloaded = $asset -and !$executable -and [bool](Find-OrcaInstaller)
    } | ConvertTo-Json -Compress
    exit 0
}
if ($active -and $Action -eq 'start') { exit 0 }
if ($executable -and !(Test-OrcaSignature $executable)) { exit 12 }
if ($Action -eq 'info') {
    $version = $null
    if ($executable) { $version = Get-OrcaDesktopVersion $executable }
    [pscustomobject]@{ installed = [bool]$executable; version = $version } | ConvertTo-Json -Compress
    exit 0
}
if (!$executable) { exit 11 }
$launched = Start-OrcaProgram $executable -Serve -BeforeLaunch {
    if ((Get-OrcaMainProcesses (Get-OrcaCandidates -Strict)) -or (Get-OrcaListeners)) {
        throw 'Another process is running'
    }
}
Get-OrcaInstanceId $launched
