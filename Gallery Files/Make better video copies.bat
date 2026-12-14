@echo off
rem Makes playable, cleaned-up MP4 copies of tape and other videos into gallery\playback\ (originals are not touched).
rem Safe to run again: it only does videos that don't have a copy yet. Close the window to stop; it resumes next time.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0make-video-copies.ps1" %*
echo.
pause
