@echo off
setlocal DisableDelayedExpansion
node.exe -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" >nul 2>nul
if errorlevel 1 (
  echo Direct sign-in requires Node.js 22 or newer.
  echo For the offline guide or an OpenAI-compatible server, open webSMLM.html instead.
  pause
  exit /b 1
)
node.exe "%~dp0tools\assistant.mjs" --open
if errorlevel 1 (
  pause
  exit /b 1
)
