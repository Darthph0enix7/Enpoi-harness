@echo off
rem Start the harness from this stick. Chats and settings stay in its data folder.
setlocal
set "TARGET=win32-x64"
if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "TARGET=win32-arm64"
if /i "%PROCESSOR_ARCHITEW6432%"=="ARM64" set "TARGET=win32-arm64"
rem The smoke harness switch is never honoured by a normal start.
set "DSH_USB_TEST_HARNESS="
set "DSH_STICK_TEST_MACHINE_ID="
"%~dp0node\%TARGET%\node.exe" "%~dp0app\lib\main.js" --data "%~dp0data" %*
if errorlevel 1 pause
