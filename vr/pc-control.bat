@echo off
rem PC-control helper for the VR room. Run it only while you want to flip the mouse between VR and PC.
rem Hotkey: Ctrl+Alt+P. Close this window (or Ctrl+C) to stop it.
cd /d "%~dp0"
node pc-control.js
pause
