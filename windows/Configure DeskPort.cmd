@echo off
setlocal
"%~dp0runtime\node.exe" "%~dp0windows\launcher.mjs" --configure
if errorlevel 1 pause
