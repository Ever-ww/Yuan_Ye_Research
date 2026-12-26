@echo off
setlocal EnableExtensions DisableDelayedExpansion
title YY-Research Desktop
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-yy.ps1" -Desktop
if errorlevel 1 (
    pause
    exit /b 1
)
exit /b 0
