@echo off
rem Attach a terminal to the running stick, or start it in terminal mode.
setlocal
set "TARGET=win32-x64"
if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "TARGET=win32-arm64"
if /i "%PROCESSOR_ARCHITEW6432%"=="ARM64" set "TARGET=win32-arm64"
rem The smoke harness switch is never honoured by a normal start.
set "DSH_USB_TEST_HARNESS="
set "DSH_STICK_TEST_MACHINE_ID="
"%~dp0node\%TARGET%\node.exe" "%~dp0app\lib\attach-client.js" --data "%~dp0data" %*
