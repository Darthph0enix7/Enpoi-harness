@echo off
rem dsh-tui: launch enpoi-tui through the bundled Node launcher.
rem Equivalent to: node bin\dsh-tui.js <args>
rem   --resume: read %USERPROFILE%\.dsh-tui\resume.txt and feed it to the TUI as
rem             DSH_TUI_RESUME_SESSION (the TUI writes the chosen session id
rem             there on /resume; see src/sessionHistory.ts).
rem Prereq: Node.js 24+ on PATH (or installed with the package). Run from the
rem         repository/app root so bin\dsh-tui.js resolves.
rem NODE_ENV defaults to production: the React renderer's development build
rem records unbounded performance.measure() entries and OOMs long sessions.
rem WORKSPACE: 工作目录（默认当前目录；可用 DSH_TUI_WORKSPACE 环境变量覆盖）。
setlocal
if not defined NODE_ENV set "NODE_ENV=production"
set "WORKSPACE=%DSH_TUI_WORKSPACE%"
if "%WORKSPACE%"=="" set "WORKSPACE=%CD%"
cd /d "%WORKSPACE%"

set "DSH_NODE="
if exist "%~dp0runtime\node\current\node.exe" set "DSH_NODE=%~dp0runtime\node\current\node.exe"
if not defined DSH_NODE for /d %%D in ("%~dp0runtime\node\*") do if exist "%%~fD\node.exe" set "DSH_NODE=%%~fD\node.exe"
if not defined DSH_NODE if exist "%~dp0..\..\..\..\runtime\node\current\node.exe" set "DSH_NODE=%~dp0..\..\..\..\runtime\node\current\node.exe"
if not defined DSH_NODE for /d %%D in ("%~dp0..\..\..\..\runtime\node\*") do if exist "%%~fD\node.exe" set "DSH_NODE=%%~fD\node.exe"
if not defined DSH_NODE if exist "%~dp0..\..\..\runtime\node\current\node.exe" set "DSH_NODE=%~dp0..\..\..\runtime\node\current\node.exe"
if not defined DSH_NODE for /d %%D in ("%~dp0..\..\..\runtime\node\*") do if exist "%%~fD\node.exe" set "DSH_NODE=%%~fD\node.exe"
if not defined DSH_NODE where node >nul 2>nul
if not defined DSH_NODE if errorlevel 1 (
  echo [dsh-tui] 未找到 node.exe。请先安装 Node.js 24+ 1>&2
  exit /b 1
)
if not defined DSH_NODE set "DSH_NODE=node"

set "LAUNCHER=%~dp0bin\dsh-tui.js"
if not exist "%LAUNCHER%" (
  echo [dsh-tui] 未找到启动器 "%LAUNCHER%" 1>&2
  exit /b 1
)

set "ARGS="
:parse
if "%~1"=="" goto :run
if /i "%~1"=="--resume" (
  if exist "%USERPROFILE%\.dsh-tui\resume.txt" (
    set /p DSH_TUI_RESUME_SESSION=<"%USERPROFILE%\.dsh-tui\resume.txt"
  ) else (
    set "ARGS=%ARGS% --resume"
  )
) else (
  set "ARGS=%ARGS% "%~1""
)
shift
goto :parse

:run
"%DSH_NODE%" "%LAUNCHER%" %ARGS%
endlocal
