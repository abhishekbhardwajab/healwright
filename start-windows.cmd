@echo off
rem Double-click to start healwright on Windows.
title healwright
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo healwright needs Node.js, which is free. Install the LTS version from https://nodejs.org, then double-click this file again.
  start "" https://nodejs.org
) else (
  node scripts\easy-start.mjs
)
echo.
pause
