@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem ==========================================================
rem  Project Fatfish 0.4.8 - launcher
rem
rem  Why goto labels instead of if(...) blocks:
rem  the install path contains "(2)". After %CD% expands,
rem  that closing paren terminates the if-block early and
rem  cmd prints "... was unexpected at this time".
rem
rem  Why everything here is pure ASCII:
rem  with chcp 65001 cmd reads this file as UTF-8, and CJK
rem  punctuation gets cut in half, producing stray commands.
rem ==========================================================

if not exist "node_modules\electron\dist\electron.exe" goto :nocore
if not exist "dist\index.html" goto :nohtml

rem do not start a second instance: they fight over the GPU cache lock
set _RUN=0
tasklist /FI "IMAGENAME eq electron.exe" /NH 2>nul | find /I "electron.exe" >nul
if %ERRORLEVEL%==0 set _RUN=1
if %_RUN%==1 goto :already

echo Starting, wait 15~25 sec for the model to load ...
start "" "node_modules\electron\dist\electron.exe" .
exit /b 0

:already
echo.
echo  Already running - not starting a second instance.
echo  To restart: taskkill /IM electron.exe /F  then run this again.
echo.
ping -n 4 127.0.0.1 >nul
exit /b 0

:nocore
echo.
echo  [ERROR] electron.exe not found
echo    cwd      : %CD%
echo    expected : node_modules\electron\dist\electron.exe
echo    fix      : run  npm install  in this folder
echo.
pause
exit /b 1

:nohtml
echo.
echo  [ERROR] dist\index.html not found
echo    cwd : %CD%
echo.
pause
exit /b 1