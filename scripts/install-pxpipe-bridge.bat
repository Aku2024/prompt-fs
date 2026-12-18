@echo off
setlocal
echo Installing silent Windows Startup launcher for prompt-fs pxpipe-bridge...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$nodeExe = (Get-Command node).Source; $scriptDir = Split-Path -Parent '%~f0'; $bridgeJs = Join-Path $scriptDir 'pxpipe-bridge.cjs'; $startupDir = [Environment]::GetFolderPath('Startup'); $vbs = Join-Path $startupDir 'prompt-fs-pxpipe-bridge.vbs'; $content = \"Set WshShell = CreateObject(`\"WScript.Shell`\")`r`nWshShell.Run `\"`\"`\"$nodeExe`\"`\" `\"`\"$bridgeJs`\"`\"`\", 0, False`r`n\"; [System.IO.File]::WriteAllText($vbs, $content, [System.Text.Encoding]::Unicode); Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*pxpipe-bridge.cjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; Start-Process wscript.exe -ArgumentList ('\"' + $vbs + '\"')"
echo.
echo Done! prompt-fs pxpipe-bridge is now running silently on http://127.0.0.1:47822
echo and will auto-start whenever Windows boots (no terminal window).
echo To remove it later, run uninstall-pxpipe-bridge.bat.
pause
