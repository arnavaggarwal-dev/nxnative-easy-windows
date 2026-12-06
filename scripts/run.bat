@echo off
rem Run from source on Windows (needs Python 3.10+ from python.org, with "tcl/tk" ticked - the default)
cd /d "%~dp0\.."
if not exist .venv ( py -3 -m venv .venv || goto :err )
.venv\Scripts\pip install -q -r requirements.txt || goto :err
.venv\Scripts\python -m nxcloud %*
exit /b
:err
echo Setup failed. Install Python 3 from https://www.python.org/downloads/ and try again.
pause
