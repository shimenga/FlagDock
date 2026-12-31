@echo off
cd /d "%~dp0"
where bun >nul 2>nul
if errorlevel 1 (
  echo Bun was not found in PATH.
  pause
  exit /b 1
)
bun run start --open
if errorlevel 1 pause
