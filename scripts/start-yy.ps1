param([switch]$Desktop)
$ErrorActionPreference = 'Stop'
# A newer PowerShell parent may omit the Windows PowerShell modules that provide Get-FileHash.
$env:PSModulePath = "$PSHOME\Modules;$env:PSModulePath"
$project = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $project
$source = Test-Path -LiteralPath 'package.json' -PathType Leaf
$cache = Join-Path $project '.cache'
$architecture = $env:PROCESSOR_ARCHITEW6432
if (!$architecture) { $architecture = $env:PROCESSOR_ARCHITECTURE }

function Save-YYArchive([string]$name, [string]$url, [string]$archive, [string]$expected) {
    $ProgressPreference = 'SilentlyContinue'
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive -TimeoutSec 300
            break
        } catch {
            if ($attempt -eq 3) {
                throw "$name 下载失败，请检查网络或代理后重新双击 YY-Research.cmd。$($_.Exception.Message)"
            }
            Write-Warning "$name 下载中断，正在重试（$attempt/2）…"
            Start-Sleep -Seconds $attempt
        }
    }
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expected) {
        throw "$name 安装包 SHA-256 校验失败，已中止安装。请检查网络后重试。"
    }
}

function Remove-YYStage([string]$stage) {
    if ((Resolve-Path -LiteralPath $stage).ProviderPath -eq $stage -and
        (Split-Path -Parent $stage) -eq $cache -and (Split-Path -Leaf $stage) -match '^(node|uv)-download-[a-f0-9]{32}$' -and
        !((Get-Item -LiteralPath $stage -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
}

function Get-YYNode {
    $systemNode = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue
    $candidates = @((Join-Path $project 'runtime\node.exe')) + @($systemNode.Source)
    foreach ($candidate in $candidates) {
        if (!$candidate -or !(Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
        $npm = Join-Path (Split-Path -Parent $candidate) 'npm.cmd'
        if ($source -and !(Test-Path -LiteralPath $npm -PathType Leaf)) { continue }
        $version = & $candidate -p 'process.versions.node'
        if ($LASTEXITCODE -eq 0 -and [version]$version -ge [version]'22.13.0') { return $candidate }
    }

    # SHA-256 pins from https://nodejs.org/en/blog/release/v24.24.0
    switch ($architecture) {
        'AMD64' {
            $arch = 'x64'
            $expected = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
        }
        'ARM64' {
            $arch = 'arm64'
            $expected = 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f'
        }
        default { throw 'YY 需要 Windows x64 或 ARM64。' }
    }
    $folder = "node-v24.24.0-win-$arch"
    $runtime = Join-Path $cache $folder
    $node = Join-Path $runtime 'node.exe'
    if (Test-Path -LiteralPath $node -PathType Leaf) {
        if ($source -and !(Test-Path -LiteralPath (Join-Path $runtime 'npm.cmd') -PathType Leaf)) {
            throw "Node.js 缓存缺少 npm.cmd。请移走 $runtime 后重新双击 YY-Research.cmd。"
        }
        return $node
    }

    Write-Host '正在从 nodejs.org 下载并校验项目所需的 Node.js 24…'
    $stage = Join-Path $cache ('node-download-' + [guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($stage)
    $archive = Join-Path $stage 'node.zip'
    try {
        Save-YYArchive 'Node.js' "https://nodejs.org/dist/v24.24.0/$folder.zip" $archive $expected
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::ExtractToDirectory($archive, $stage)
        $extracted = Join-Path $stage $folder
        if ((Resolve-Path -LiteralPath $extracted).ProviderPath -ne $extracted -or
            [IO.Path]::GetFullPath($runtime) -ne (Join-Path $project ".cache\$folder")) {
            throw '无法确认 Node.js 的解压目录。'
        }
        [IO.Directory]::Move($extracted, $runtime)
    } finally {
        Remove-YYStage $stage
    }
    return $node
}

function Get-YYUv {
    # Official .zip.sha256 values at https://github.com/astral-sh/uv/releases/tag/0.14.0
    # Also pin the only file extracted from each ZIP so cached copies can be verified offline.
    switch ($architecture) {
        'AMD64' {
            $arch = 'x86_64'
            $expected = '4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f'
            $binary = '6f6a56ca3972fb9cee588969bb47ae8578c8a19e484eb3cb6bea3aeaca8f4646'
        }
        'ARM64' {
            $arch = 'aarch64'
            $expected = '8499027486706f43a068b484e8ff22cc2eafe84d9207da46de848832544ff404'
            $binary = '7045eed7618878c5073489ff0c0c7f91ac1c69b00de4dac686269255229246e7'
        }
        default { throw 'YY 需要 Windows x64 或 ARM64。' }
    }
    $folder = Join-Path $cache "uv-0.14.0-$arch"
    $uv = Join-Path $folder 'uv.exe'
    if (!(Test-Path -LiteralPath $uv -PathType Leaf)) {
        Write-Host '正在从 Astral 下载并校验便携版 uv 0.14.0…'
        $stage = Join-Path $cache ('uv-download-' + [guid]::NewGuid().ToString('N'))
        [void][IO.Directory]::CreateDirectory($stage)
        $archive = Join-Path $stage 'uv.zip'
        $extracted = Join-Path $stage 'uv.exe'
        try {
            Save-YYArchive 'uv' "https://releases.astral.sh/github/uv/releases/download/0.14.0/uv-$arch-pc-windows-msvc.zip" $archive $expected
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            $zip = [IO.Compression.ZipFile]::OpenRead($archive)
            try {
                [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry('uv.exe'), $extracted)
            } finally { $zip.Dispose() }
            [void][IO.Directory]::CreateDirectory($folder)
            [IO.File]::Move($extracted, $uv)
        } finally { Remove-YYStage $stage }
    }
    if ((Get-FileHash -LiteralPath $uv -Algorithm SHA256).Hash -ne $binary) {
        throw "uv.exe SHA-256 校验失败，已停止执行。请移走 $folder 后重新双击 YY-Research.cmd。"
    }
    return $uv
}

function Initialize-YYFrontend([string]$npm) {
    $lock = Get-Item -LiteralPath 'package-lock.json'
    $installed = Get-Item -LiteralPath 'node_modules\.package-lock.json' -Force -ErrorAction SilentlyContinue
    $install = !$installed -or $lock.LastWriteTimeUtc -gt $installed.LastWriteTimeUtc
    $tools = @('vite', 'typescript', 'sirv')
    if ($Desktop) { $tools += 'electron' }
    if (Test-Path -LiteralPath 'frontend\src\plugins\read\panel.ts') { $tools += @('pdfjs-dist', 'lucide') }
    if (Test-Path -LiteralPath 'frontend\src\plugins\write\panel.ts') { $tools += @('codemirror', '@codemirror/legacy-modes') }
    foreach ($tool in $tools) {
        if (!(Test-Path -LiteralPath "node_modules\$tool\package.json")) { $install = $true }
    }
    if ($install) {
        Write-Host '正在准备 YY 项目依赖…'
        $npmArgs = @('ci')
        if (Test-Path -LiteralPath 'node_modules' -PathType Container) { $npmArgs = @('install', '--no-save') }
        $npmArgs += @('--include=dev', '--include=optional', '--no-audit', '--no-fund')
        & $npm @npmArgs
        if ($LASTEXITCODE -ne 0) {
            # Older locks also contain mirror URLs. Retry with the configured npm registry and the same integrity pins.
            Write-Warning '前端依赖下载未完成，正在通过 npm 配置的源重试…'
            & $npm @npmArgs --replace-registry-host=always
        }
        if ($LASTEXITCODE -ne 0) { throw '前端依赖安装失败，请检查网络、npm 源和项目文件是否完整后重新双击 YY-Research.cmd。' }
    }

    $page = Get-Item -LiteralPath 'dist\index.html' -ErrorAction SilentlyContinue
    $inputs = Get-Item -LiteralPath 'frontend\index.html','frontend\tsconfig.json','vite.config.mjs','package.json'
    $inputs += Get-ChildItem -LiteralPath 'frontend\src' -Recurse
    if (Test-Path -LiteralPath 'resources\fonts') {
        $inputs += Get-ChildItem -LiteralPath 'resources\fonts' -Recurse -File
        $inputs += Get-Item -LiteralPath 'scripts\font-audit.mjs'
    }
    # A copied or removed manifest can leave every source timestamp older than the build.
    # Vite empties dist on rebuild, so this snapshot belongs only to this build.
    $snapshot = 'dist\.yy-plugin-manifests'
    $manifests = $inputs | Where-Object { !$_.PSIsContainer -and $_.Name -ceq 'manifest.ts' } | Sort-Object FullName
    $signature = (@('v1') + @(foreach ($file in $manifests) {
        $file.Directory.Name + ' ' + (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
    })) -join "`n"
    $previous = Get-Content -LiteralPath $snapshot -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
    if ($install -or !$page -or $signature -cne $previous -or
        ($inputs | Where-Object { $_.LastWriteTimeUtc -gt $page.LastWriteTimeUtc })) {
        Write-Host '正在构建 YY 工作台…'
        & $npm run build
        if ($LASTEXITCODE -ne 0) { throw 'YY 构建失败，请查看上面的错误信息。' }
        Set-Content -LiteralPath $snapshot -Value $signature -Encoding UTF8 -NoNewline
    }
}

$failed = @()
try {
    # Serialize double-clicks for this checkout, without blocking other isolated copies.
    $hash = [Security.Cryptography.SHA256]::Create()
    try { $key = [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($project.ToUpperInvariant()))) }
    finally { $hash.Dispose() }
    $prepare = [Threading.Mutex]::new($false, ('Local\YY-Research-Prepare-' + $key))
    try {
        try { $prepare.WaitOne() | Out-Null } catch [Threading.AbandonedMutexException] {}
        $node = Get-YYNode
        $bin = Split-Path -Parent $node
        $env:Path = "$bin;$env:Path"
        if ($source) {
            Initialize-YYFrontend (Join-Path $bin 'npm.cmd')
            if ($Desktop) {
                & $node (Join-Path $PSScriptRoot 'setup-desktop.mjs')
                if ($LASTEXITCODE -ne 0) { throw '桌面运行环境准备失败，请检查网络并重新打开 YY-Research-Desktop.cmd。' }
            }
            $uv = $null
            $uvFailed = $false
            foreach ($service in @(
                @{ name = 'Read、Write 和 Skills'; script = 'setup-read.mjs'; deps = 'backend\requirements.txt' }
                @{ name = 'Note'; script = 'setup-note.mjs'; deps = 'backend\src\note\requirements.txt' }
            )) {
                if (!(Test-Path -LiteralPath $service.deps -PathType Leaf)) { continue }
                $script = Join-Path $PSScriptRoot $service.script
                if (!(Test-Path -LiteralPath $script -PathType Leaf)) { throw "缺少 $script，请重新完整解压 YY。" }
                # No uv, Python launcher, or network required when the existing environment is healthy.
                & $node $script --if-needed --bootstrap
                $status = $LASTEXITCODE
                if ($status -eq 10 -and !$uvFailed) {
                    if (!$uv) {
                        try { $uv = Get-YYUv } catch { $uvFailed = $true; Write-Warning $_.Exception.Message }
                    }
                    if ($uv) {
                        & $node $script --if-needed --uv $uv
                        $status = $LASTEXITCODE
                    }
                }
                if ($status -ne 0) { $failed += $service.name }
            }
        }
    } finally {
        $prepare.ReleaseMutex()
        $prepare.Dispose()
    }
    if (!(Test-Path -LiteralPath 'dist\index.html')) { throw '找不到工作台页面，请完整解压 YY 项目后再运行。' }
    if ($failed.Count) {
        $summary = ($failed -join '、') + ' 依赖准备失败。请检查上方提示，修复后重新双击 YY-Research.cmd 重试。'
        if ($env:YY_SETUP_ONLY -eq '1') { throw $summary }
        Write-Warning "$summary 仍可使用其他已就绪的插件。"
    }
    if ($env:YY_SETUP_ONLY -eq '1') { Write-Host 'YY-Research 环境已就绪。'; exit 0 }
    Write-Host '正在打开 YY-Research…'
    if ($Desktop) {
        $env:npm_node_execpath = $node
        Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
        Start-Process -FilePath (Join-Path $project 'node_modules\electron\dist\electron.exe') -ArgumentList 'desktop/main.cjs' -WorkingDirectory $project
        exit 0
    }
    & $node (Join-Path $PSScriptRoot 'launch-yy.mjs')
    exit $LASTEXITCODE
} catch {
    Write-Host "YY 启动失败。$($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
