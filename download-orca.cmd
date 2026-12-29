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

echo Downloading the Orca Windows installer with its runtime...
set "orca_url=https://github.com/stablyai/orca/releases/latest/download/%orca_asset%"
rem The helper keeps redirects and validators private. Only the workspace needs machine-readable progress.
set "orca_progress="
if /i "%~1"=="--for-workspace" if defined YY_ORCA_WATCH_DOWNLOAD set "orca_progress=1"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0backend\src\orca\download.ps1"
if errorlevel 1 goto :failed
echo Downloaded: "%orca_target%"

:done
if defined orca_for_install (
    endlocal & set "YY_ORCA_INSTALLER_PATH=%orca_target%" & exit /b 0
)
pause
exit /b 0

:failed
echo Unable to save the Orca installer. See the error above.
if not defined orca_for_install pause
exit /b 1
