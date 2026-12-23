# Exercise only temporary profiles and the copy of Uninstall.exe built by this test.
param(
    [Parameter(Mandatory)][ValidateSet('Defaults','Remove','Legacy','Corrupt','ReplaceRoot','ReplaceReceipt','Changed','Retry')][string]$Case,
    [switch]$LockEngine
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$stage = (Get-Location).Path
if ((Split-Path -Leaf $stage) -notmatch '^yy-tex-test-[a-zA-Z0-9]+$' -or
    (Split-Path -Parent $stage) -ne (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName.TrimEnd('\')) {
    throw 'Unexpected fixture path'
}
$root = Join-Path $stage 'portable'
$base = Join-Path $stage $Case
$tex = Join-Path $base 'local\YY-Research\Tools\TinyTeX'
$assembly = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes("$root\Uninstall.exe"))
$flags = [Reflection.BindingFlags]'Instance,Public,NonPublic'
$type = $assembly.GetType('YYRemoval.Cleanup',$true)
$safe = $type.GetMethod('Safe',[Reflection.BindingFlags]'Static,NonPublic')
if (!$safe.Invoke($null,[object[]]@("$tex"))) { throw 'Unsafe fixture path' }
$store = $type.GetConstructors($flags)[0].Invoke([object[]]@("$root\app","$base\local","$base\user"))
$type.GetMethod('ReadReceipt',$flags).Invoke($store,$null)
$managed = $type.GetProperty('HasManagedTinyTeX',$flags).GetValue($store)

if ($Case -eq 'Defaults') {
    # Construct the real controls without displaying the window or invoking Host().
    Add-Type -AssemblyName System.Windows.Forms
    $runner = $assembly.GetType('YYRemoval.Runner')
    # Runner compares profile defaults to decide which options to show. It only
    # receives our temporary store, never the paths used by Wizard.Open().
    $env:USERPROFILE = [Environment]::GetFolderPath('UserProfile')
    $env:LOCALAPPDATA = [Environment]::GetFolderPath('LocalApplicationData')
    $job = [Activator]::CreateInstance($runner,$flags,$null,[object[]]@($store,''),$null)
    $wizard = $assembly.GetType('YYRemoval.Wizard')
    $form = [Activator]::CreateInstance($wizard,$flags,$null,[object[]]@($job),$null)
    try {
        $wizard.GetMethod('Prepare',$flags).Invoke($form,[object[]]@($form,[EventArgs]::Empty))
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while ($wizard.GetField('loading',$flags).GetValue($form)) {
            if ($timer.Elapsed.TotalSeconds -gt 5) { throw 'The wizard did not finish loading' }
            [Windows.Forms.Application]::DoEvents()
            Start-Sleep -Milliseconds 10
        }
        $options = $wizard.GetField('options',$flags).GetValue($form)
        if (!$options['yyTinyTeX'].Enabled -or $options['yyTinyTeX'].Checked) {
            throw 'The managed TinyTeX option must be opt-in'
        }
        $choices = [Collections.Generic.HashSet[string]]::new()
        foreach ($item in $options.GetEnumerator()) {
            if ($item.Value.Checked -and $item.Value.Enabled) { [void]$choices.Add($item.Key) }
        }
        $type.GetMethod('Local',$flags).Invoke($store,[object[]](,$choices))
    } finally { $form.Dispose() }
} else {
    if ($Case -eq 'ReplaceReceipt') {
        [IO.File]::WriteAllText("$tex\.yy-tinytex-install.dat",'changed')
    } elseif ($Case -eq 'ReplaceRoot') {
        # Preserve the inventory and every child identity, changing only the root.
        $old = Join-Path $base 'old'
        [IO.Directory]::Move($tex,$old)
        [void][IO.Directory]::CreateDirectory($tex)
        Get-ChildItem -LiteralPath $old -Force | Move-Item -Destination $tex
    }
    if ($LockEngine) { $locked = [IO.File]::OpenRead("$tex\bin\windows\pdflatex.exe") }
    try { $type.GetMethod('RemoveTinyTeX',$flags).Invoke($store,[object[]]@([Action[int]]{})) }
    finally { if ($locked) { $locked.Dispose() } }
}
@{managed=$managed;partial=$type.GetField('Partial',$flags).GetValue($store)} | ConvertTo-Json -Compress
