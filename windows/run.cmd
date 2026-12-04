@echo off
rem WorkBuddy Proxy - run the server in this window, without installing.
rem Useful for a quick test: the panel is at http://127.0.0.1:3000/

setlocal
set "HOST=127.0.0.1"
if "%PORT%"=="" set "PORT=3000"
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on this machine.
  echo Install it with:  winget install OpenJS.NodeJS.LTS
  echo then run this file again.
  pause
  exit /b 1
)

node src\index.js
pause
