@echo off
setlocal
title FumenLive OMR
cd /d "%~dp0"

rem ---- FumenLive OMR launcher ----
rem Everything (Python, OMR engine, models) is downloaded automatically into the .tools folder
rem on the first run. Nothing is installed elsewhere on the PC. Delete this folder to uninstall.

set "TOOLS=%~dp0.tools"
set "UV=%TOOLS%\uv.exe"
set "UV_CACHE_DIR=%TOOLS%\cache"
set "UV_PYTHON_INSTALL_DIR=%TOOLS%\python"
set "PYTHONUTF8=1"

if not exist "%UV%" (
  echo [FumenLive OMR] First-time setup: downloading uv ...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; [Net.ServicePointManager]::SecurityProtocol='Tls12'; $d=$env:TOOLS; New-Item -ItemType Directory -Force -Path $d | Out-Null; $z=Join-Path $d 'uv.zip'; Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-pc-windows-msvc.zip' -OutFile $z; Expand-Archive -Path $z -DestinationPath $d -Force; Remove-Item $z; $f=Get-ChildItem -Path $d -Recurse -Filter uv.exe | Select-Object -First 1; if ($f -and $f.DirectoryName -ne $d) { Copy-Item $f.FullName $d }"
  if not exist "%UV%" goto :fail
)

echo [FumenLive OMR] Starting...
echo   The first run downloads Python and the OMR engine (about 1 GB). Please wait a few minutes.
echo   You can minimize this black window. Closing the app window stops everything.
"%UV%" run --python 3.12 "%~dp0launcher.py" %*
if errorlevel 1 goto :fail
exit /b 0

:fail
echo.
echo [FumenLive OMR] Something went wrong. Please take a screenshot of this window.
pause
exit /b 1
