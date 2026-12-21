@echo off
chcp 65001>nul
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0verify.ps1"
if errorlevel 1 (
  echo.
  echo [!] verify.ps1 exited with error %errorlevel%
  pause
)
