$ErrorActionPreference = 'Stop'
try {
    $app = Split-Path -Parent $PSScriptRoot
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    Add-Type -AssemblyName System.Web.Extensions
    if (!(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'uninstall\Wizard.cs') -PathType Leaf)) {
        if ((Split-Path -Leaf $app) -ne 'app') { throw 'Unknown portable path' }
        # Load the packaged form into memory so the portable binary can be
        # removed without scheduling a task, rebooting, or copying an EXE.
        $exe = Join-Path (Split-Path -Parent $app) 'Uninstall.exe'
        $bytes = [System.IO.File]::ReadAllBytes($exe)
        $assembly = [System.Reflection.Assembly]::Load($bytes)
        $hash = [System.Security.Cryptography.SHA256]::Create()
        try { $digest = [BitConverter]::ToString($hash.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() }
        finally { $hash.Dispose() }
    } else {
        if (!$env:YY_WIZARD_HOST) {
            $runtime = Join-Path $app 'runtime\node.exe'
            $env:YY_WIZARD_NODE = if (Test-Path -LiteralPath $runtime -PathType Leaf) { $runtime }
                else { (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source }
        }
        $sources = @('Cleanup', 'Runner', 'Wizard') | ForEach-Object {
            [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot "uninstall\$_.cs"))
        }
        Add-Type -TypeDefinition ($sources -join [Environment]::NewLine) -ReferencedAssemblies 'System.Core','System.Drawing','System.Windows.Forms','System.Web.Extensions'
        $digest = ''
    }
    Set-Location -LiteralPath $env:SystemRoot
    [Environment]::CurrentDirectory = $env:SystemRoot
    [YYRemoval.Wizard]::Open($app, $digest)
} catch {
    if (!$env:YY_WIZARD_HOST) {
        Add-Type -AssemblyName System.Windows.Forms
        [void][Windows.Forms.MessageBox]::Show('Unable to open the maintenance wizard. Please extract the complete package.', 'YY-Research')
    }
    exit 1
}
