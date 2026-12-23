@echo off
rem Tester release: starts the SAP Cloud ALM Test Case Generator on this computer and opens it in
rem the browser. It listens on 127.0.0.1 only, on the first free port from 8080. Close this window
rem to stop it. The model settings come from .env beside this file (copy .env.example to .env).
rem The application is in testcase-generator\ beside this file; Node.js is in package\node.
rem Options are passed on, e.g.  Start-TestCase-Generator.bat --no-browser
setlocal
title SAP Cloud ALM Test Case Generator
set "APP=%~dp0testcase-generator"

echo.
echo   SAP Cloud ALM Test Case Generator
echo   =================================
echo.

if not exist "%APP%\tcgen.mjs" (
  echo [ERROR] Extract the whole zip first: right-click the zip, choose Extract All,
  echo         then run %~nx0 from the extracted folder.
  goto :fail
)

rem The release carries Node.js in package\node; the PC's own is used only without it.
if exist "%~dp0package\node\node.exe" set "PATH=%~dp0package\node;%PATH%"
where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js was not found: package\node\node.exe is missing. Extract the whole
  echo         zip again, then run this again.
  goto :fail
)

if not exist "%~dp0.env" (
  echo No .env yet: the app opens, but cannot generate test cases until the model is set.
  echo Copy .env.example to .env in this folder, set the model settings from your project team,
  echo then start again.
  echo.
)

cd /d "%APP%"
node tcgen.mjs %*
echo.
echo The Test Case Generator has stopped.

:fail
echo.
echo Press any key to close this window.
pause >nul
exit /b 1
