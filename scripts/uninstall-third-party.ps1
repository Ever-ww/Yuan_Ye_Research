param(
    [Parameter(Mandatory)][ValidateSet('Orca', 'TinyTeX')][string]$Product
)

$ErrorActionPreference = 'Stop'

# Called only after the user selects the product in the native wizard.
# Do not run UninstallString, a script from PATH or a command from the browser.
function Test-PlainItem([string]$Path, [bool]$Directory) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    return $item.PSIsContainer -eq $Directory -and
        !($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)
}

function Get-OrcaSigner([string]$Path) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    $certificate = $signature.SignerCertificate
    $info = (Get-Item -LiteralPath $Path).VersionInfo
    if ($signature.Status -eq 'Valid' -and $certificate -and
        $certificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) -eq 'SignPath Foundation' -and
        $info.ProductName -eq 'Orca' -and $info.CompanyName -eq 'stablyai') {
        return $certificate.Thumbprint
    }
}

function Open-OrcaWizard {
    $roots = @((Join-Path $env:LOCALAPPDATA 'Programs'), $env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'), $env:ProgramW6432)
    $folders = @()
    foreach ($root in $roots) {
        if (!$root -or $root -notmatch '^[a-z]:\\') { continue }
        $folder = Join-Path $root 'Orca'
        if ($folder -notin $folders -and (Test-Path -LiteralPath (Join-Path $folder 'Orca.exe') -PathType Leaf)) {
            $folders += $folder
        }
    }
    if ($folders.Count -ne 1) { return $false }
    $folder = $folders[0]
    $app = Join-Path $folder 'Orca.exe'
    $wizard = Join-Path $folder 'Uninstall Orca.exe'
    foreach ($dir in @((Split-Path -Parent $folder), $folder, (Join-Path $folder 'resources'))) {
        if (!(Test-PlainItem $dir $true)) { return $false }
    }
    foreach ($file in @($app, $wizard, (Join-Path $folder 'resources\app.asar'))) {
        if (!(Test-PlainItem $file $false)) { return $false }
    }
    # Deny replacement between signature verification and interactive launch.
    $handle = [System.IO.File]::Open($wizard, 'Open', 'Read', 'Read')
    try {
        $signer = Get-OrcaSigner $app
        if (!$signer -or $signer -ne (Get-OrcaSigner $wizard)) { return $false }
        Start-Process -FilePath $wizard -WorkingDirectory $folder
        return $true
    } finally {
        $handle.Dispose()
    }
}

function Test-TinyTeXRegistration {
    # A project-local .cache\TinyTeX installation is portable. Its unsigned
    # Perl scripts can resolve a different TeX distribution through PATH.
    foreach ($hive in 'HKCU:', 'HKLM:') {
        foreach ($view in 'Software', 'Software\WOW6432Node') {
            $entries = Get-ItemProperty -Path "$hive\$view\Microsoft\Windows\CurrentVersion\Uninstall\*" -Name DisplayName -ErrorAction SilentlyContinue
            foreach ($item in $entries) {
                if ($item.DisplayName -eq 'TinyTeX') { return $true }
            }
        }
    }
    return $false
}

try {
    if ($Product -eq 'Orca') {
        try { if (Open-OrcaWizard) { exit 0 } } catch { }
    } elseif (!(Test-TinyTeXRegistration)) {
        Start-Process -FilePath 'https://yihui.org/tinytex/#:~:text=To%20uninstall%20TinyTeX'
        exit 10
    }
    Start-Process -FilePath 'ms-settings:appsfeatures'
    exit 10
} catch {
    exit 1
}
