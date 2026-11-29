@echo off
setlocal EnableExtensions
cd /d "%~dp0"

rem SSH tunnel to SubToAPI on the VPS (localhost:8787).
rem Key: %USERPROFILE%\.ssh\id_rsa
rem Host: 82.26.151.125

set "HOST=82.26.151.125"
set "USER=root"
set "KEY=%USERPROFILE%\.ssh\id_rsa"
set "LOCAL_PORT=8787"
set "REMOTE=127.0.0.1:8787"

where ssh >nul 2>&1
if errorlevel 1 (
  echo OpenSSH client not found. Install "OpenSSH Client" in Windows Optional Features.
  pause
  exit /b 1
)

if not exist "%KEY%" (
  echo SSH key not found: %KEY%
  pause
  exit /b 1
)

rem If the panel already answers locally, just open the browser.
powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing http://127.0.0.1:%LOCAL_PORT%/ -TimeoutSec 2 | Out-Null; exit 0 } catch { exit 1 }" >nul 2>&1
if not errorlevel 1 (
  start "" "http://127.0.0.1:%LOCAL_PORT%/"
  exit /b 0
)

rem Free local port if a stale listener is stuck (best-effort).
for /f "tokens=5" %%P in ('netstat -ano ^| findstr /R /C:":%LOCAL_PORT% .*LISTENING"') do (
  taskkill /F /PID %%P >nul 2>&1
)

echo Starting SSH tunnel to %USER%@%HOST% ...
start "SubToAPI SSH tunnel" /MIN ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=4 -i "%KEY%" -L %LOCAL_PORT%:%REMOTE% %USER%@%HOST%

echo Waiting for tunnel...
set "OK=0"
for /l %%I in (1,1,20) do (
  powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing http://127.0.0.1:%LOCAL_PORT%/ -TimeoutSec 2 | Out-Null; exit 0 } catch { exit 1 }" >nul 2>&1
  if not errorlevel 1 (
    set "OK=1"
    goto :open
  )
  timeout /t 1 /nobreak >nul
)

:open
if "%OK%"=="1" (
  start "" "http://127.0.0.1:%LOCAL_PORT%/"
  echo Panel: http://127.0.0.1:%LOCAL_PORT%/
  echo Keep the minimized "SubToAPI SSH tunnel" window open while using the panel.
  exit /b 0
)

echo Tunnel did not come up. Check SSH key, network, and that sub-to-api is running on the VPS.
pause
exit /b 1
