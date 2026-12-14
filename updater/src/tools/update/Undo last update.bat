@echo off
rem Puts back the gallery app files from before the last update.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update.ps1" -Undo %* & echo. & pause & exit /b
