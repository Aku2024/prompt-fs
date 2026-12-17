@echo off
setlocal
set "VBS_PATH=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\prompt-fs-pxpipe-bridge.vbs"
if exist "%VBS_PATH%" (
  del "%VBS_PATH%"
  echo Removed Startup launcher: %VBS_PATH%
) else (
  echo Startup launcher not found.
)
echo Stopping any running pxpipe-bridge node process...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*pxpipe-bridge.cjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
echo Done.
pause
