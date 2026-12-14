@echo off
setlocal
cd /d "%~dp0"
title Refresh gallery from Immich (read-only)

set "PY="
where py >nul 2>&1 && set "PY=py"
if not defined PY where python >nul 2>&1 && set "PY=python"
if not defined PY goto nopy
if not exist "immich_refresh.py" goto nofile
if not exist "config.json" goto nofile

rem ---- API key: environment variable or config.json; otherwise ask (kept only for this window) ----
if defined IMMICH_API_KEY goto run
%PY% -c "import json,sys;k=json.load(open('config.json',encoding='utf-8-sig')).get('api_key','');sys.exit(0 if k and not k.startswith('PASTE') else 1)" >nul 2>&1
if not errorlevel 1 goto run
echo.
echo No API key found in config.json. Paste it here; it is only kept while this window is open.
set /p "IMMICH_API_KEY=API key: "

:run
echo.
echo A window opens where you choose what to refresh. Information is ticked;
echo photo and video downloads are not. Nothing on your Immich server is changed.
echo.
%PY% immich_refresh.py %*
echo.
pause
goto end

:nopy
echo.
echo Python was not found. Install it from https://www.python.org/downloads/
echo and tick "Add python.exe to PATH" in the installer, then run this again.
echo.
pause
goto end

:nofile
echo.
echo immich_refresh.py and config.json must be in the same folder as this .bat file.
echo Put both files next to run_immich_export.bat.
echo.
pause

:end
endlocal
