@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
set "BRIDGE_JS=%SCRIPT_DIR%pxpipe-bridge.cjs"
set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "VBS_PATH=%STARTUP_DIR%\prompt-fs-pxpipe-bridge.vbs"

echo Installing silent Windows Startup launcher for prompt-fs pxpipe-bridge...
(
  echo Set WshShell = CreateObject("WScript.Shell"^)
  echo WshShell.Run "node """ ^& "%BRIDGE_JS%" ^& """", 0, False
) > "%VBS_PATH%"

echo Starting pxpipe-bridge silently in the background now...
wscript.exe "%VBS_PATH%"
echo.
echo Done! prompt-fs pxpipe-bridge is now running silently on http://127.0.0.1:47822
echo and will auto-start whenever Windows boots (no terminal window).
echo To remove it later, run uninstall-pxpipe-bridge.bat.
pause
