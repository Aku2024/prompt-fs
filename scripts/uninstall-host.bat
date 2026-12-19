@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -Command "$regKey = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.prompt_fs.host'; if (Test-Path $regKey) { Remove-Item -Path $regKey -Force; Write-Host 'Removed registry key.' } else { Write-Host 'Registry key not found.' }; $scriptDir = Split-Path -Parent '%~f0'; foreach ($f in 'prompt-fs-host.bat','com.prompt_fs.host.json') { $p = Join-Path $scriptDir $f; if (Test-Path $p) { Remove-Item -Path $p -Force; Write-Host ('Removed ' + $p) } }"
echo Done!
pause
