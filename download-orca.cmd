@echo off
setlocal EnableExtensions DisableDelayedExpansion

set "orca_for_install="
if /i "%~1"=="--for-install" set "orca_for_install=1"
if /i "%~1"=="--for-workspace" set "orca_for_install=1"

set "orca_arch=%PROCESSOR_ARCHITECTURE%"
if defined PROCESSOR_ARCHITEW6432 set "orca_arch=%PROCESSOR_ARCHITEW6432%"
set "orca_asset="
if /i "%orca_arch%"=="AMD64" set "orca_asset=orca-windows-setup.exe"
if /i "%orca_arch%"=="ARM64" set "orca_asset=orca-windows-setup-arm64.exe"
if not defined orca_asset (
    echo Unsupported Windows architecture: "%orca_arch%". Requires x64 or ARM64.
    goto :failed
)

set "orca_dir=%USERPROFILE%\Downloads"
if not exist "%orca_dir%\." mkdir "%orca_dir%"
if not exist "%orca_dir%\." goto :failed

set "orca_target=%orca_dir%\%orca_asset%"
rem YY has checked the cached installer. Preserve an invalid or unrelated existing file.
if /i "%~1"=="--for-workspace" if exist "%orca_target%" (
    set "orca_target=%orca_dir%\YY-%RANDOM%-%RANDOM%-%orca_asset%"
)
if exist "%orca_target%" (
    if /i "%~1"=="--for-workspace" goto :failed
    echo Already downloaded: "%orca_target%"
    goto :done
)

set "orca_partial=%orca_target%.%RANDOM%-%RANDOM%.part"
if exist "%orca_partial%" goto :failed
echo Downloading the Orca Windows installer with its runtime...
set "orca_url=https://github.com/stablyai/orca/releases/latest/download/%orca_asset%"
rem Only YY's private pipe needs the file name and response headers. No header files on disk.
set "orca_progress="
if /i "%~1"=="--for-workspace" if defined YY_ORCA_WATCH_DOWNLOAD (
    for %%P in ("%orca_partial%") do echo YY_PART %%~nxP
    set "orca_progress=--silent --dump-header -"
)
"%SystemRoot%\System32\curl.exe" --disable %orca_progress% --fail --location --retry 1 --connect-timeout 15 --speed-limit 1024 --speed-time 60 --max-time 1800 --proto "=https" --proto-redir "=https" --output "%orca_partial%" "%orca_url%"
if not errorlevel 1 goto :downloaded

rem Windows PowerShell also honors the user's system proxy on networks where curl cannot connect.
if defined orca_progress echo YY_RETRY
echo Retrying with Windows network settings...
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command ^
    "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue';" ^
    "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12;" ^
    "Invoke-WebRequest -UseBasicParsing -Uri $env:orca_url -OutFile $env:orca_partial -TimeoutSec 1800"
if errorlevel 1 goto :download_failed

:downloaded
move /-Y "%orca_partial%" "%orca_target%" <nul >nul
if errorlevel 1 goto :download_failed
echo Downloaded: "%orca_target%"

:done
if defined orca_for_install (
    endlocal & set "YY_ORCA_INSTALLER_PATH=%orca_target%" & exit /b 0
)
pause
exit /b 0

:download_failed
if exist "%orca_partial%" del /q "%orca_partial%"

:failed
echo Unable to save the Orca installer. See the error above.
if not defined orca_for_install pause
exit /b 1
