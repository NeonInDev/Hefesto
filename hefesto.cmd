@echo off
setlocal
set "HEFESTO_HOME=%~dp0"
set "HEFESTO_DATA_DIR=%LOCALAPPDATA%\Hefesto"
set "PATH=C:\Program Files\nodejs;%APPDATA%\npm;%PATH%"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js nao encontrado. Instale o Node 26+ e tente de novo.
  exit /b 1
)

where opencode >nul 2>nul
if errorlevel 1 (
  echo opencode nao encontrado. Instale com: npm install -g opencode-ai
  exit /b 1
)

cd /d "%~dp0"
node "%~dp0bin\hefesto.mjs" %*
exit /b %ERRORLEVEL%
