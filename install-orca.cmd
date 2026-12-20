@echo off
setlocal EnableExtensions DisableDelayedExpansion
title Orca Setup
set "YY_ORCA_INSTALLER_PATH="

echo Preparing Orca Setup...
call "%~dp0download-orca.cmd" --for-install
if errorlevel 1 goto :failed

echo Verifying the installer and opening Orca Setup...
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -Command ^
    "$ErrorActionPreference = 'Stop';" ^
    "$installer = Get-Item -LiteralPath $env:YY_ORCA_INSTALLER_PATH;" ^
    "if ($installer.PSIsContainer) { throw 'The installer path refers to a directory.' };" ^
    "$signature = Get-AuthenticodeSignature -LiteralPath $installer.FullName;" ^
    "$simpleName = [System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName;" ^
    "if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.GetNameInfo($simpleName, $false) -ne 'SignPath Foundation' -or $installer.VersionInfo.ProductName -ne 'Orca') { throw ('Could not verify the Orca installer. Move the existing file out of Downloads and run setup again: ' + $installer.FullName) };" ^
    "$setup = Start-Process -FilePath $installer.FullName -PassThru -Wait;" ^
    "exit $setup.ExitCode"
set "orca_setup_result=%ERRORLEVEL%"
if not "%orca_setup_result%"=="0" (
    echo Orca Setup returned exit code %orca_setup_result%.
    goto :failed
)

echo Orca Setup finished.
pause
exit /b 0

:failed
echo Setup did not complete. See the message above.
pause
exit /b 1
