@echo off
cd /d "%~dp0"
where node >nul 2>nul
if %errorlevel%==0 (
  echo Starting OAW using Node.js...
  start "" http://localhost:8080
  node server.js
  exit /b
)
if not exist oaw-server.exe (
  echo Compiling OAW server...
  "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /optimize+ /target:exe /out:oaw-server.exe /r:System.Net.Http.dll /r:System.Web.Extensions.dll server.cs
)
echo Starting OAW Radar Server on http://localhost:8080 ...
start "" http://localhost:8080
oaw-server.exe 8080
