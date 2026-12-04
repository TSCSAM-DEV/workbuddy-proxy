@echo off
rem WorkBuddy Proxy - Windows entry point.
rem
rem Double-click this file, or run it from a terminal. It hands over to
rem PowerShell with the execution policy relaxed for this one run, so nothing
rem has to be changed on the machine.
rem
rem   install.cmd                  install and start
rem   install.cmd -Port 8080       pick the port
rem   install.cmd -Uninstall       remove it again

setlocal

set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS%" set "PS=powershell.exe"

"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
set "RC=%ERRORLEVEL%"

echo.
pause
exit /b %RC%
