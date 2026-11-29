@echo off
setlocal
pushd "%~dp0" || exit /b 1
where node >nul 2>nul
if errorlevel 1 (
  echo DUO needs Node.js 18 or newer. Install it from https://nodejs.org
  pause
  popd
  exit /b 1
)
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 18 ? 0 : 1)"
if errorlevel 1 (
  echo DUO needs Node.js 18 or newer.
  pause
  popd
  exit /b 1
)
echo Keep this window open. Press Ctrl+C to stop DUO.
node server.js
set "duo_exit_code=%errorlevel%"
if not "%duo_exit_code%"=="0" pause
popd
exit /b %duo_exit_code%
