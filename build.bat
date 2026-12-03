@echo off
setlocal
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 goto :error
)
call npm run pack
if errorlevel 1 goto :error
echo.
echo Build finished: dist\APFK-win32-x64\APFK.exe
pause
exit /b 0

:error
echo.
echo Build failed.
pause
exit /b 1
