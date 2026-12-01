@echo off
chcp 65001 >nul
title OBD Relay - وسيط فاحص السيارة
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js غير مثبّت على اللابتوب.
  echo ثبّته من https://nodejs.org (اختر زر LTS الأخضر) ثم أعد تشغيل هالملف.
  pause
  exit /b 1
)
cd /d "%~dp0"
node obd-relay.js
pause
