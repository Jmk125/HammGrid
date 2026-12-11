@echo off
setlocal

rem ---------------------------------------------------------------------------
rem  HammGrid backup. Run this before any code changes on the live server.
rem  Safe to run while the server is running.
rem
rem  Writes to %USERPROFILE%\Documents\hamm-grid-backups (outside the app folder):
rem    db\app-<timestamp>.db   a consistent snapshot of the database, one per run
rem    files\                  copy of data\ (PDFs, thumbnails, documents, ...).
rem                            Adds new/changed files; never deletes anything,
rem                            so a file removed from data\ by mistake survives here.
rem ---------------------------------------------------------------------------

rem Same Node lookup as start.bat, falling back to whatever node is on PATH.
set "NODE_DIR=C:\Users\hc.62\Documents\Tools\node"
if exist "%NODE_DIR%\node.exe" set "PATH=%NODE_DIR%;%PATH%"

cd /d "%~dp0"

set "BACKUP_ROOT=%USERPROFILE%\Documents\hamm-grid-backups"
for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss"') do set "TS=%%i"

echo Backing up HammGrid to %BACKUP_ROOT%
echo.

node src\scripts\backup-db.js "%BACKUP_ROOT%\db\app-%TS%.db"
if errorlevel 1 (
  echo.
  echo *** DATABASE BACKUP FAILED - do not make changes until this is fixed. ***
  pause
  exit /b 1
)

echo.
echo Copying data files (only new or changed files are copied)...
robocopy "data" "%BACKUP_ROOT%\files" /E /XF app.db app.db-wal app.db-shm /R:1 /W:1 /NFL /NDL /NP /NJH
if errorlevel 8 (
  echo.
  echo *** FILE COPY HAD ERRORS - check the output above. ***
  pause
  exit /b 1
)

echo.
echo Backup complete: %TS%
pause
