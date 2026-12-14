@echo off
setlocal
cd /d "%~dp0"
rem 1) the Family Gallery app, if it has been placed in tools\gallery-app
if exist "tools\gallery-app\Family Gallery.exe" start "" "tools\gallery-app\Family Gallery.exe" & goto end
rem 2) otherwise the small server (needs tools\node\node.exe and tools\server\server.js); opens your normal browser
if exist "tools\node\node.exe" if exist "tools\server\server.js" start "Family Gallery server - close this window to stop" /min "tools\node\node.exe" "tools\server\server.js" --root "%~dp0." --open & goto end
rem 3) plain page, no live video conversion
start "" "START HERE.html"
echo Opened the plain gallery. For live video playback, add the app or node (see README.txt).
timeout /t 6 >nul
:end
endlocal
