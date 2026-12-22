@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "YY_WIZARD_HOST="
set "YY_WIZARD_NODE="
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -STA -NonInteractive -ExecutionPolicy Bypass -File "%~dp0scripts\uninstall.ps1"
if errorlevel 1 pause
