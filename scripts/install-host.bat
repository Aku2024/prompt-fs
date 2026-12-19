@echo off
setlocal
set "EXT_ID=%~1"
if "%EXT_ID%"=="" (
  echo Open chrome://extensions in Chrome, enable Developer mode, copy the ID of prompt-fs.
  set /p "EXT_ID=Enter prompt-fs Chrome Extension ID (32 lowercase letters a-p): "
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "$id = '%EXT_ID%'.Trim().ToLower(); if ($id -notmatch '^[a-p]{32}$') { Write-Error ('Invalid Chrome Extension ID: ' + $id); exit 1 }; $nodeExe = (Get-Command node).Source; $scriptDir = Split-Path -Parent '%~f0'; $launcherBat = Join-Path $scriptDir 'prompt-fs-host.bat'; $manifestPath = Join-Path $scriptDir 'com.prompt_fs.host.json'; $utf8NoBom = [System.Text.UTF8Encoding]::new($false); $batContent = \"@echo off`r`n`\"$nodeExe`\" `\"%%~dp0prompt-fs-host.cjs`\" %%*`r`n\"; [System.IO.File]::WriteAllText($launcherBat, $batContent, $utf8NoBom); $manifest = [ordered]@{ name = 'com.prompt_fs.host'; description = 'prompt-fs local command and pxpipe helper'; path = $launcherBat; type = 'stdio'; allowed_origins = @('chrome-extension://' + $id + '/') } | ConvertTo-Json -Depth 4; [System.IO.File]::WriteAllText($manifestPath, $manifest, $utf8NoBom); $regKey = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.prompt_fs.host'; New-Item -Path $regKey -Force | Out-Null; Set-ItemProperty -Path $regKey -Name '(default)' -Value $manifestPath; Write-Host 'Registered com.prompt_fs.host for extension ID:' $id; Write-Host 'No background server needed - Chrome launches it automatically when prompt-fs uses it.';"
if errorlevel 1 (
  pause
  exit /b 1
)
echo.
echo Done! Reload prompt-fs in chrome://extensions once so Chrome picks up nativeMessaging.
pause
