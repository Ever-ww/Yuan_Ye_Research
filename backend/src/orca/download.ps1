# Windows PowerShell 5.1. Never print response headers, signed redirects or raw exceptions.
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$source = [uri]$env:orca_url
$target = $env:orca_target
$partial = $target + '.' + [guid]::NewGuid().ToString('N') + '.part'
$hosts = @('github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com',
           'github-releases.githubusercontent.com')

function Get-DownloadProxy {
    # Retain explicit HTTP proxies used for HTTPS downloads. On failure the
    # next attempt falls back to Windows' own network settings.
    $value = if ($env:HTTPS_PROXY) { $env:HTTPS_PROXY } else { $env:ALL_PROXY }
    if (!$value) { return }
    try {
        $address = [uri]$value
        if ($address.Scheme -ne 'http' -or $address.UserInfo) { return }
        $proxy = [Net.WebProxy]::new($address)
        $exclude = foreach ($item in ($env:NO_PROXY -split ',')) {
            $domain = $item.Trim().TrimStart('.')
            if ($domain -eq '*') { return }
            if ($domain) { '^https?://([^/]+\.)?' + [regex]::Escape($domain) + '(:\d+)?$' }
        }
        if ($exclude) { $proxy.BypassList = [string[]]@($exclude) }
        return $proxy
    } catch { return }
}

function Write-TransferProgress([string]$Phase, [long]$Received, [long]$Total) {
    if ($env:orca_progress) {
        [Console]::Out.WriteLine("YY_PROGRESS $Phase $Received $Total")
    } elseif ($Phase -eq 'retrying') {
        Write-Host 'Connection interrupted. Retrying download...'
    } elseif ($Total) {
        Write-Host ('Downloading {0:P0} ({1:N1} / {2:N1} MB)' -f ($Received / $Total), ($Received / 1MB), ($Total / 1MB))
    } else {
        Write-Host ('Downloaded {0:N1} MB' -f ($Received / 1MB))
    }
}

# Request bytes=0- even on the first attempt. GitHub supplies the full size in
# Content-Range even if the transfer itself is chunked. Follow only HTTPS asset
# redirects, starting at /latest each time so an expired signed URL can renew.
function Open-InstallerResponse([long]$Offset, [string]$Validator, [bool]$Range, $Proxy) {
    $url = $source
    for ($i = 0; $i -lt 6; $i++) {
        if ($url.Scheme -ne 'https' -or !$url.IsDefaultPort -or $url.UserInfo -or $url.Host -notin $hosts) {
            throw 'Unexpected download host'
        }
        $request = [Net.HttpWebRequest]::Create($url)
        if ($Proxy) { $request.Proxy = $Proxy }
        $request.AllowAutoRedirect = $false
        $request.UserAgent = 'YY-Research'
        $request.Headers['Accept-Encoding'] = 'identity'
        $request.Timeout = 15000
        # Apply the timeout to an idle read, not to the whole installer.
        $request.ReadWriteTimeout = 30000
        if ($Range) {
            $request.AddRange($Offset)
            if ($Offset) { $request.Headers['If-Range'] = $Validator }
        }
        $result = $request.GetResponse()
        if ([int]$result.StatusCode -notin 301,302,303,307,308) { return $result }
        try {
            $location = $result.Headers['Location']
            if (!$location) { throw 'Missing redirect' }
            $url = [uri]::new($url, $location)
        } finally { $result.Dispose() }
    }
    throw 'Too many redirects'
}

function Get-InstallerLength([uri]$Url, [string]$Tag, $Proxy) {
    # Some proxies remove Content-Length from a streamed GET. Only trust a
    # separate size lookup if it describes the exact same representation.
    if (!$Tag) { return 0L }
    $head = $null
    try {
        $request = [Net.HttpWebRequest]::Create($Url)
        if ($Proxy) { $request.Proxy = $Proxy }
        $request.Method = 'HEAD'
        $request.AllowAutoRedirect = $false
        $request.Headers['Accept-Encoding'] = 'identity'
        $request.Headers['If-Match'] = $Tag
        $request.Timeout = 4000
        $head = $request.GetResponse()
        if ([int]$head.StatusCode -eq 200 -and $head.Headers['ETag'] -ceq $Tag -and $head.ContentLength -gt 0) {
            return $head.ContentLength
        }
    } catch { $head = $_.Exception.GetBaseException().Response }
    finally { if ($head) { $head.Dispose() } }
    return 0L
}

function Receive-Installer([IO.FileStream]$File) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $buffer = [byte[]]::new(128KB)
    $total = 0L
    $etag = $null
    $range = $true
    $proxy = Get-DownloadProxy
    for ($attempt = 0; $attempt -lt 4; $attempt++) {
        if ($attempt) {
            Write-TransferProgress retrying $File.Position $total
            Start-Sleep -Seconds ([math]::Pow(2, $attempt - 1))
        }
        # A different release may now occupy /latest. Never splice two files.
        $offset = if ($range -and $etag -and $total -gt $File.Position) { $File.Position } else { 0L }
        $response = $null
        try {
            $response = Open-InstallerResponse $offset $etag $range $proxy
            $tag = $response.Headers['ETag']
            if ($tag -cnotmatch '^"[^"]+"$') { $tag = $null }
            $length = $response.ContentLength
            if ([int]$response.StatusCode -eq 206) {
                $span = $response.Headers['Content-Range']
                if (!$range -or $span -notmatch '^bytes (\d+)-(\d+)/(\d+)$' -or
                    [long]$Matches[1] -ne $offset -or [long]$Matches[2] + 1 -ne [long]$Matches[3] -or
                    [long]$Matches[3] -le $offset -or ($length -ge 0 -and $offset + $length -ne [long]$Matches[3]) -or
                    ($offset -and ($tag -cne $etag -or $total -ne [long]$Matches[3]))) {
                    $range = $false
                    throw 'Unexpected byte range'
                }
                $total = [long]$Matches[3]
            } elseif ([int]$response.StatusCode -eq 200) {
                # If-Range failed or the server does not support ranges.
                $offset = 0L
                $total = if ($length -ge 0) { $length } else { Get-InstallerLength $response.ResponseUri $tag $proxy }
            } else { throw 'Unexpected response' }
            if (!$offset) { $File.SetLength(0) }
            $etag = $tag
            $range = $true
            Write-TransferProgress downloading $File.Position $total
            $stream = $response.GetResponseStream()
            $nextReport = 0
            while (($count = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
                if ($total -and $File.Position + $count -gt $total) { throw 'Excess data' }
                $File.Write($buffer, 0, $count)
                if ($clock.ElapsedMilliseconds -ge $nextReport) {
                    Write-TransferProgress downloading $File.Position $total
                    $nextReport = $clock.ElapsedMilliseconds + 250
                }
            }
            if (!$File.Position -or ($total -and $File.Position -ne $total)) { throw 'Incomplete transfer' }
            Write-TransferProgress downloading $File.Position $total
            return
        } catch {
            if (!$response) { $proxy = $null }
            $errorResponse = $_.Exception.GetBaseException().Response
            if ($errorResponse) {
                if ([int]$errorResponse.StatusCode -eq 416) { $range = $false }
                $errorResponse.Dispose()
            }
        } finally {
            if ($response) { $response.Dispose() }
        }
    }
    throw 'Download failed'
}

try {
    # One exclusive file per invocation. Neither a retry nor cleanup can adopt a
    # pre-existing installer or a partial file from another task.
    $file = [IO.File]::Open($partial, 'CreateNew', 'Write', 'None')
    try {
        try { Receive-Installer $file } finally { $file.Dispose() }
        [IO.File]::Move($partial, $target)
    } catch {
        [IO.File]::Delete($partial)
        throw
    }
    if ($env:orca_progress) { [Console]::Out.WriteLine('YY_FILE ' + [IO.Path]::GetFileName($target)) }
} catch { exit 1 }
