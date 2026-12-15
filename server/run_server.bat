@echo off
setlocal
cd /d "%~dp0"

if exist ".venv\Scripts\python.exe" goto :VENV_READY

echo [1/4] Checking for installed Python...
set "SYS_PYTHON="

if exist "%LocalAppData%\Programs\Python\Python311\python.exe" set "SYS_PYTHON=%LocalAppData%\Programs\Python\Python311\python.exe"
if exist "%LocalAppData%\Programs\Python\Python312\python.exe" set "SYS_PYTHON=%LocalAppData%\Programs\Python\Python312\python.exe"
if exist "%LocalAppData%\Programs\Python\Python310\python.exe" set "SYS_PYTHON=%LocalAppData%\Programs\Python\Python310\python.exe"
if exist "C:\Python311\python.exe" set "SYS_PYTHON=C:\Python311\python.exe"
if exist "C:\Python312\python.exe" set "SYS_PYTHON=C:\Python312\python.exe"

if defined SYS_PYTHON goto :CREATE_VENV

python -c "import sys; sys.exit(0)" >nul 2>&1
if %ERRORLEVEL% EQU 0 (
    set "SYS_PYTHON=python"
    goto :CREATE_VENV
)

echo [1/4] Python is not installed. Downloading official Python 3.11.9 installer...
set "INSTALLER=%TEMP%\python-3.11.9-amd64.exe"
curl.exe -L "https://www.python.org/ftp/python/3.11.9/python-3.11.9-amd64.exe" -o "%INSTALLER%"

if not exist "%INSTALLER%" (
    echo [ERROR] Failed to download Python installer. Please check your internet connection.
    pause
    exit /b 1
)

echo [1/4] Installing Python 3.11.9 automatically ^(takes 15-30 seconds^)...
start /wait "" "%INSTALLER%" /quiet InstallAllUsers=0 PrependPath=1 Include_test=0
del /q "%INSTALLER%" >nul 2>&1

if exist "%LocalAppData%\Programs\Python\Python311\python.exe" (
    set "SYS_PYTHON=%LocalAppData%\Programs\Python\Python311\python.exe"
) else (
    echo [ERROR] Python automatic installation did not complete at expected path.
    pause
    exit /b 1
)

:CREATE_VENV
echo [2/4] Creating Python virtual environment ^(.venv^)...
"%SYS_PYTHON%" -m venv .venv

if not exist ".venv\Scripts\python.exe" (
    echo [ERROR] Failed to create virtual environment.
    pause
    exit /b 1
)

:VENV_READY
echo [3/4] Checking and installing required packages...
".venv\Scripts\python.exe" -m pip install --upgrade pip
".venv\Scripts\python.exe" -m pip install -r requirements.txt

call "%~dp0register_auto_start.bat" --silent >nul 2>&1

echo.
echo ========================================================
echo  [4/4] Starting Chzzk Live Subtitle Server
echo  WebSocket URL: ws://127.0.0.1:8765/ws
echo ========================================================
".venv\Scripts\python.exe" main.py --compute-type int8 --idle-timeout 30
pause
