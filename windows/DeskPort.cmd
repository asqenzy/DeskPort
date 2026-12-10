@echo off
setlocal
"%~dp0runtime\node.exe" "%~dp0windows\launcher.mjs" %*
if errorlevel 1 pause
