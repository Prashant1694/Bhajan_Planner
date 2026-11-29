@echo off
rem One-time setup of the Bhajan Planner audio bridge launcher, for the Windows user who runs it.
rem No administrator rights; nothing is installed outside this user's registry and Start menu.
rem   - the studio's "Start bridge" button (the bhajan-bridge://start link) starts the bridge, hidden
rem   - Start menu > Bhajan Planner: Start / Stop / Restart audio bridge, status, logs
rem   - optionally: the bridge starts when you sign in to Windows
rem Run it again after moving this project folder. Undo: setup-bridge-launcher.cmd uninstall
setlocal
set "HERE=%~dp0"
set "PY="
rem the py launcher names the real interpreter; "where python" may find the Microsoft Store stub first
for /f "delims=" %%P in ('py -3 -c "import sys; print(sys.executable)" 2^>nul') do if not defined PY set "PY=%%P"
if not defined PY for /f "delims=" %%P in ('where python 2^>nul ^| findstr /v /i "WindowsApps"') do if not defined PY set "PY=%%P"
if not defined PY (
  echo Python was not found. Install Python 3 from python.org first ^(tick "Add python.exe to PATH"^).
  pause
  exit /b 1
)

if /i "%~1"=="uninstall" (
  "%PY%" "%HERE%bridge_launcher.pyw" uninstall
  pause
  exit /b
)

echo Bhajan Planner audio bridge: one-time setup for %USERNAME%
echo Python: %PY%
echo.
set "AUTO="
choice /c YN /m "Start the audio bridge automatically when you sign in to Windows (it only opens the audio interface while the studio uses it)"
if errorlevel 2 (set "AUTO=") else (set "AUTO=--autostart")

"%PY%" "%HERE%bridge_launcher.pyw" install %AUTO% %*
if errorlevel 1 (
  echo Setup failed.
  pause
  exit /b 1
)
echo.
choice /c YN /m "Start the audio bridge now"
if errorlevel 2 goto done
"%PY%" "%HERE%bridge_launcher.pyw" start
:done
echo.
pause
