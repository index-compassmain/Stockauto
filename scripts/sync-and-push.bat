@echo off
chcp 65001 >nul
cd /d C:\Projects\index-compass-shared
node scripts\daily-tv-sync.mjs
node scripts\fetch-44-sectors.mjs
if %errorlevel% neq 0 exit /b 1
git add data\market-snapshot.json
git diff --cached --quiet
if %errorlevel% equ 0 exit /b 0
git commit -m "chore: update market snapshot"
git push origin main
