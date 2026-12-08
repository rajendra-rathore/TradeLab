@echo off
cd /d "%~dp0"
if exist "work\.venv\Scripts\python.exe" (
  "work\.venv\Scripts\python.exe" ui_server.py --open
) else (
  set "PYTHONPATH=%~dp0work\deps"
  where pymanager >nul 2>nul
  if errorlevel 1 (
    python ui_server.py --open
  ) else (
    pymanager exec -V:3.12 ui_server.py --open
  )
)
if errorlevel 1 pause
