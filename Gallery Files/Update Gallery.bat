@echo off
rem Updates the gallery app files on this drive (never photos, videos or favorites). Add -Undo to go back one version.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\update\update.ps1" -Root "%~dp0." %* & echo. & pause & exit /b
