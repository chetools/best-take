@echo off
rem Best Take Setup Wizard (Windows) - double-click to start.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto no_node
for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set NODE_MAJOR=%%v
if %NODE_MAJOR% LSS 18 goto old_node
node scripts\setup-wizard.mjs %*
pause
exit /b 0
:no_node
echo Node.js 18 or newer is required but was not found.
echo Please install it from https://nodejs.org/ and then double-click this file again.
pause
exit /b 1
:old_node
echo Node.js 18 or newer is required; found an older version.
echo Please update it from https://nodejs.org/ and then double-click this file again.
pause
exit /b 1
