@echo off
if not exist "%~dp0update\update.json" (echo. & echo  Please unzip the update first: right-click the .zip file, choose "Extract All...", then open the new folder and double-click "Install update.bat" there. & echo. & pause & exit /b)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update\update.ps1" -Package "%~dp0update" %* & echo. & pause & exit /b
