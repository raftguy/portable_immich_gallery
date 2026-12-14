@echo off
setlocal
cd /d "%~dp0"
title Immich export (read-only)

rem ---- find Python -------------------------------------------------------
set "PY="
where py >nul 2>&1 && set "PY=py"
if not defined PY where python >nul 2>&1 && set "PY=python"
if not defined PY goto nopy
if not exist "immich_export_v3.1.py" goto nofile
if not exist "config.json" goto nofile

rem ---- API key: use the environment variable or config.json if either has one;
rem ---- otherwise ask (the typed key is kept only for this window, never saved) ----
if defined IMMICH_API_KEY goto menu
%PY% -c "import json,sys;k=json.load(open('config.json',encoding='utf-8')).get('api_key','');sys.exit(0 if k and not k.startswith('PASTE') else 1)" >nul 2>&1
if not errorlevel 1 goto menu
echo.
echo No API key found in config.json. Paste it here; it is only kept while this window is open.
set /p "IMMICH_API_KEY=API key: "

:menu
echo.
echo ================== IMMICH EXPORT - READ ONLY ==================
echo   1  Probe            check connection and key permissions
echo   2  Albums           list albums and open albums.csv to tick them
echo   3  Test manifest    20 items, nothing downloaded
echo   4  Download         download what the LAST manifest lists
echo   5  Verify           check downloaded files against SHA256SUMS
echo   6  FULL manifest    size estimate for all ticked albums, no downloads
echo   7  FULL manifest, ignoring cached details (use after changing key permissions)
echo   Q  Quit
echo ================================================================
set "CH="
set /p "CH=Choose: "
if /i "%CH%"=="1" goto c1
if /i "%CH%"=="2" goto c2
if /i "%CH%"=="3" goto c3
if /i "%CH%"=="4" goto c4
if /i "%CH%"=="5" goto c5
if /i "%CH%"=="6" goto c6
if /i "%CH%"=="7" goto c7
if /i "%CH%"=="Q" goto end
goto menu

:c1
%PY% immich_export.py probe
goto after

:c2
%PY% immich_export.py albums
if exist "albums.csv" (
  echo.
  echo Opening albums.csv. Put an x in the include column, save as CSV, then CLOSE it before re-running anything.
  start "" "albums.csv"
)
goto after

:c3
%PY% immich_export.py manifest --limit 20
goto after

:c4
echo.
echo This will download files into the output_dir from config.json.
choice /c YN /m "Download now"
if errorlevel 2 goto menu
%PY% immich_export.py download
goto after

:c5
%PY% immich_export.py verify
goto after

:c6
%PY% immich_export.py manifest
goto after

:c7
%PY% immich_export.py manifest --fresh
goto after

:after
echo.
pause
goto menu

:nopy
echo.
echo Python was not found. Install it from https://www.python.org/downloads/
echo and tick "Add python.exe to PATH" in the installer, then run this again.
echo.
pause
goto end

:nofile
echo.
echo immich_export.py and config.json must be in the same folder as this .bat file.
echo.
pause

:end
endlocal
