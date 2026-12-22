$ErrorActionPreference = 'Stop'
$helper = Join-Path $PSScriptRoot 'isolated.ps1'
$env:LOCALAPPDATA = $PSScriptRoot
$env:ProgramFiles = Join-Path $PSScriptRoot 'Apps'
$env:ProgramW6432 = $env:ProgramFiles
[Environment]::SetEnvironmentVariable('ProgramFiles(x86)', $env:ProgramFiles)
$calls = [System.Collections.Generic.List[string]]::new()

function Get-AuthenticodeSignature {
    param($LiteralPath)
    $app = (Split-Path -Leaf $LiteralPath) -eq 'Orca.exe'
    $certificate = [pscustomobject]@{ Thumbprint = if ($mode -eq 'mismatch' -and $app) { 'B' } else { 'A' } }
    $certificate | Add-Member -MemberType ScriptMethod -Name GetNameInfo -Value {
        if ($mode -eq 'wrong-publisher') { 'Another publisher' } else { 'SignPath Foundation' }
    }
    $status = if (($mode -eq 'unsigned-app' -and $app) -or ($mode -eq 'unsigned-wizard' -and !$app)) { 'NotSigned' } else { 'Valid' }
    [pscustomobject]@{ Status = $status; SignerCertificate = $certificate }
}
function Get-Item {
    param($LiteralPath, [switch]$Force)
    $item = Microsoft.PowerShell.Management\Get-Item -LiteralPath $LiteralPath
    $attributes = if ($mode -eq 'link') { [System.IO.FileAttributes]::ReparsePoint } else { $item.Attributes }
    $name = if ($mode -eq 'other-product') { 'Other' } else { 'Orca' }
    [pscustomobject]@{
        Attributes = $attributes
        PSIsContainer = $item.PSIsContainer
        VersionInfo = @{ ProductName = $name; CompanyName = 'stablyai' }
    }
}
function Get-ItemProperty {
    param($Path, $Name)
    $display = if ($mode -eq 'registered') { 'TinyTeX' } else { 'TeX Live' }
    [pscustomobject]@{ DisplayName = $display; UninstallString = 'untrusted command' }
}
function Open-Fixture {
    param($FilePath, $WorkingDirectory, $ArgumentList)
    if ($ArgumentList -or $args) { throw 'Unexpected arguments' }
    if ($mode -eq 'blocked') { throw 'No associated app' }
    $calls.Add($FilePath)
}
function Test-Choice($Product, $mode) {
    $calls.Clear()
    & $helper -Product $Product
    [pscustomobject]@{ status = $LASTEXITCODE; targets = $calls.ToArray() }
}
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$results = @{}
foreach ($mode in @('ok','mismatch','unsigned-app','unsigned-wizard','other-product','link','wrong-publisher')) {
    $results[$mode] = Test-Choice 'Orca' $mode
}
$results.registered = Test-Choice 'TinyTeX' 'registered'
$results.portable = Test-Choice 'TinyTeX' 'portable'
$results.blocked = Test-Choice 'TinyTeX' 'blocked'
$results | ConvertTo-Json -Depth 4 -Compress
