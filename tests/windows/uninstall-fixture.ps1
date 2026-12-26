# Load only a throw-away build, never the real app entry point or a real profile.
param([ValidateSet('Defaults','Selected','Application','Draw','Bundle','Settings','Desktop')][string]$Test)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$base = (Get-Location).Path
if ((Split-Path -Leaf $base) -notmatch '^yy-remove-test-[a-zA-Z0-9]+$' -or
    (Split-Path -Parent $base) -ne (Get-Item -LiteralPath ([System.IO.Path]::GetTempPath())).FullName.TrimEnd('\')) {
    throw 'Unexpected fixture path'
}
$root = Join-Path $base 'portable'
if ($Test -eq 'Bundle') { $root = Join-Path $base 'YY-Research' }
$exe = Join-Path $root 'Uninstall.exe'
$bytes = [IO.File]::ReadAllBytes($exe)
$assembly = [Reflection.Assembly]::Load($bytes)
$hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
$flags = [Reflection.BindingFlags]'Instance,Public,NonPublic'
$type = $assembly.GetType('YYRemoval.Cleanup',$true)
$store = $type.GetConstructors($flags)[0].Invoke([object[]]@("$root\app","$base\local","$base\user"))
$choices = [System.Collections.Generic.HashSet[string]]::new()
if ($Test -eq 'Draw') {
    Add-Type -AssemblyName System.Drawing
    Add-Type -AssemblyName System.Windows.Forms
    [Windows.Forms.Application]::EnableVisualStyles()
    $job = [Activator]::CreateInstance($assembly.GetType('YYRemoval.Runner'),$flags,$null,[object[]]@($store,$hash),$null)
    $form = [Activator]::CreateInstance($assembly.GetType('YYRemoval.Wizard'),$flags,$null,[object[]]@($job),$null)
    try {
        $frame = $form.Controls[0]
        $frame.Size = $form.ClientSize
        $form.Controls.Remove($frame)
        $frame.BackColor = [Drawing.Color]::White
        $frame.Font = $form.Font
        $frame.CreateControl()
        $frame.PerformLayout()
        $bitmap = New-Object Drawing.Bitmap($frame.Width,$frame.Height)
        $frame.DrawToBitmap($bitmap,(New-Object Drawing.Rectangle(0,0,$bitmap.Width,$bitmap.Height)))
        $bitmap.Save((Join-Path $base 'preview.png'),[Drawing.Imaging.ImageFormat]::Png)
        $bitmap.Dispose()
    } finally { $form.Dispose() }
} elseif ($Test -eq 'Desktop') {
    $job = [Activator]::CreateInstance($assembly.GetType('YYRemoval.Runner'),$flags,$null,[object[]]@($store,$hash),$null)
    $other = Start-Process -FilePath "$base\YY-Research.exe" -ArgumentList '4000' -PassThru -WindowStyle Hidden
    $own = Start-Process -FilePath "$root\YY-Research.exe" -ArgumentList '1200' -PassThru -WindowStyle Hidden
    try {
        $job.GetType().GetMethod('WaitForDesktop',$flags).Invoke($job,$null)
        if (!$own.HasExited -or $other.HasExited) { throw 'Desktop wait must match the current package only' }
    } finally {
        $own.WaitForExit()
        $other.WaitForExit()
    }
} elseif ($Test -eq 'Application' -or $Test -eq 'Bundle') {
    $type.GetMethod('Program',$flags).Invoke($store,[object[]]@($hash,[Action[int]]{}))
} else {
    $type.GetMethod('ReadReceipt',$flags).Invoke($store,$null)
    if ($Test -eq 'Defaults') { $choices.UnionWith([string[]]@('cache','installer')) }
    elseif ($Test -eq 'Settings') { $choices.UnionWith([string[]]@('settings')) }
    else { $choices.UnionWith([string[]]@('read','write','note','skills')) }
    $type.GetMethod('Local',$flags).Invoke($store,[object[]](,$choices))
}
