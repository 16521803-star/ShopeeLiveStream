@echo off
setlocal
cd /d "%~dp0"
if not exist "runtime\python.exe" (
  echo Hay giai nen toan bo file ZIP truoc khi chay.
  pause
  exit /b 1
)
echo VieNeu Turbo - Windows x64
"runtime\python.exe" -B -X utf8 -u "server.py"
if errorlevel 1 (
  echo Khong khoi dong duoc. Vui long xem HUONG-DAN.txt.
  pause
)
